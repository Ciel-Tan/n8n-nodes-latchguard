import type { Api, Clock, Reply } from './api';
import { errorOf, type ErrorOutcome } from './messages';

export type Json = Record<string, unknown>;
export type ChildResult =
	| { kind: 'finished'; items: Json[] }
	| { kind: 'not_performed' }
	| { kind: 'not_started' }
	| { kind: 'paused' }
	| { kind: 'failed'; message: string };
/** Everything an n8n expression can make different for each item. */
export type Job = {
	action: string;
	key: string;
	details: Json;
	approval: boolean;
	leaseMs: number;
	effect?: 'read' | 'change' | 'delete' | 'payment';
	storeResult: boolean;
	run: () => Promise<ChildResult>;
};
export type Settings = {
	runId: string;
	approvalWaitMs: number;
	maxSteps: number;
	keepGoing: boolean;
};
export type Outcome =
	| {
			kind: 'done';
			actionId: string;
			replayed: boolean;
			recorded: boolean;
			items: Json[];
			resultStored: boolean;
	  }
	| ErrorOutcome;

type SeenKey = {
	detailsCanonical: string;
	outcome?: Outcome;
	followers: number[];
};

type PendingItem = {
	index: number;
	job: Job;
	body: string;
	actionId: string;
	expiresAt: number;
	seen: SeenKey;
};

const IN_FLIGHT_WAIT_MS = 30_000;
const IN_FLIGHT_INITIAL_DELAY_MS = 250;
const IN_FLIGHT_MAX_DELAY_MS = 2_000;
const APPROVAL_INITIAL_DELAY_MS = 1_000;
const APPROVAL_MAX_DELAY_MS = 5_000;

const HELD_CODES: ReadonlySet<string> = new Set([
	'ERR_OUTCOME_UNKNOWN',
	'ERR_ACTION_REJECTED',
	'ERR_APPROVAL_UNAVAILABLE',
	'ERR_POLICY_DENIED',
	'ERR_IDEMPOTENCY_CONFLICT',
	'IN_FLIGHT',
	'APPROVAL_PENDING',
]);

const RUN_ERROR_CODES: ReadonlySet<string> = new Set([
	'WORKFLOW_FAILED',
	'PAUSED',
	'NOT_STARTED',
	'NOT_STARTED_UNREPORTED',
	'NOT_PERFORMED',
	'NOT_PERFORMED_UNREPORTED',
]);

function isPlainObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOutcome(entry: Job | Outcome): entry is Outcome {
	return 'kind' in entry;
}

export function isHeld(code: string): boolean {
	return HELD_CODES.has(code);
}

function errorCategory(code: string): 'held' | 'run' | 'batch' {
	if (isHeld(code)) {
		return 'held';
	}
	if (RUN_ERROR_CODES.has(code)) {
		return 'run';
	}
	return 'batch';
}

function canonicalize(value: unknown): unknown {
	if (value !== null && typeof value === 'object') {
		const toJson = (value as { toJSON?: unknown }).toJSON;
		if (typeof toJson === 'function') {
			return canonicalize(toJson.call(value));
		}
		if (Array.isArray(value)) {
			return value.map(canonicalize);
		}
		const sorted: Record<string, unknown> = {};
		const record = value as Record<string, unknown>;
		for (const key of Object.keys(record).sort()) {
			const entry = record[key];
			if (entry !== undefined) {
				sorted[key] = canonicalize(entry);
			}
		}
		return sorted;
	}
	return value;
}

function canonicalDetails(details: Json): string {
	return JSON.stringify(canonicalize(details));
}

function buildReserveBody(job: Job, callId: string, settings: Settings): string {
	const payload: Record<string, unknown> = {
		runId: settings.runId,
		callId,
		action: job.action,
		args: { key: job.key, details: job.details },
		idempotencyKey: job.key,
		leaseMs: job.leaseMs,
		run: { maxSteps: settings.maxSteps },
	};
	if (job.effect) {
		payload.effectHint = job.effect;
	}
	if (job.approval) {
		payload.approval = true;
	}
	return JSON.stringify(payload);
}

function parseReplay(body: Record<string, unknown>): Extract<Outcome, { kind: 'done' }> {
	const actionId = String(body.actionId);
	if (
		body.resultStored === true &&
		isPlainObject(body.result) &&
		Array.isArray(body.result.items)
	) {
		const rawItems: unknown[] = body.result.items;
		if (rawItems.every(isPlainObject)) {
			return {
				kind: 'done',
				actionId,
				replayed: true,
				recorded: true,
				items: rawItems,
				resultStored: true,
			};
		}
	}
	return {
		kind: 'done',
		actionId,
		replayed: true,
		recorded: true,
		items: [],
		resultStored: false,
	};
}

async function executeJob(job: Job, actionId: string, api: Api, clock: Clock): Promise<Outcome> {
	if (clock.stopped()) {
		await api.fail(actionId, 'not_performed');
		return errorOf('STOPPED');
	}

	let result: ChildResult;
	try {
		result = await job.run();
	} catch {
		await api.fail(actionId, 'unknown');
		return errorOf('WORKFLOW_FAILED');
	}

	if (result.kind === 'finished') {
		const recorded = await api.commit(actionId, job.storeResult ? result.items : undefined);
		return {
			kind: 'done',
			actionId,
			replayed: false,
			recorded,
			items: result.items,
			resultStored: job.storeResult && recorded,
		};
	}

	if (result.kind === 'not_performed') {
		const released = await api.fail(actionId, 'not_performed');
		return errorOf(released ? 'NOT_PERFORMED' : 'NOT_PERFORMED_UNREPORTED');
	}

	if (result.kind === 'not_started') {
		const released = await api.fail(actionId, 'not_performed');
		return errorOf(released ? 'NOT_STARTED' : 'NOT_STARTED_UNREPORTED');
	}

	if (result.kind === 'paused') {
		await api.fail(actionId, 'unknown');
		return errorOf('PAUSED');
	}

	await api.fail(actionId, 'unknown');
	return errorOf('WORKFLOW_FAILED', result.message);
}

async function pollInFlight(
	body: string,
	api: Api,
	clock: Clock,
): Promise<Reply | 'in_flight_timeout'> {
	const deadline = clock.now() + IN_FLIGHT_WAIT_MS;
	let delay = IN_FLIGHT_INITIAL_DELAY_MS;

	while (true) {
		if (clock.stopped()) {
			return { kind: 'stopped' };
		}
		const left = deadline - clock.now();
		if (!(left > 0)) {
			return 'in_flight_timeout';
		}
		await clock.sleep(Math.min(delay, left));
		if (clock.stopped()) {
			return { kind: 'stopped' };
		}
		const reply = await api.reserve(body);
		if (reply.kind === 'stopped') {
			return reply;
		}
		const keepPolling =
			reply.kind === 'unavailable' ||
			(reply.kind === 'refused' &&
				(reply.code === 'ERR_REQUEST_IN_FLIGHT' || reply.code === 'ERR_RATE_LIMITED'));
		if (!keepPolling) {
			return reply;
		}
		delay = Math.min(delay * 2, IN_FLIGHT_MAX_DELAY_MS);
	}
}

async function reserveWithInFlightPoll(
	body: string,
	api: Api,
	clock: Clock,
): Promise<Reply | 'in_flight_timeout'> {
	if (clock.stopped()) {
		return { kind: 'stopped' };
	}
	const initial = await api.reserve(body);
	if (initial.kind === 'refused' && initial.code === 'ERR_REQUEST_IN_FLIGHT') {
		return await pollInFlight(body, api, clock);
	}
	return initial;
}

function toDuplicateOutcome(outcome: Outcome): Outcome {
	return outcome.kind === 'done' ? { ...outcome, replayed: true } : outcome;
}

function pendingError(item: PendingItem): ErrorOutcome {
	// A time of day, not "in 55 minutes": this is read later, in the executions list.
	const deadline = new Date(item.expiresAt).toISOString().slice(0, 16).replace('T', ' ');
	return errorOf('APPROVAL_PENDING', `The request expires at ${deadline} UTC.`);
}

export async function runJobs(
	jobs: Array<Job | Outcome>,
	api: Api,
	clock: Clock,
	newId: () => string,
	settings: Settings,
): Promise<Outcome[]> {
	if (jobs.length === 0) {
		return [];
	}

	if (!settings.keepGoing) {
		const badInputs = jobs.filter(
			(entry): entry is ErrorOutcome => isOutcome(entry) && entry.kind === 'error',
		);
		if (badInputs.length > 0) {
			return badInputs;
		}
	}

	const outcomes: Outcome[] = [];
	const seenByKey = new Map<string, SeenKey>();
	const pending: PendingItem[] = [];

	function resolvePending(item: PendingItem, outcome: Outcome): void {
		outcomes[item.index] = outcome;
		item.seen.outcome = outcome;
		for (const followerIndex of item.seen.followers) {
			outcomes[followerIndex] = toDuplicateOutcome(outcome);
		}
	}

	// Pass 1: reserve and process items in order; set aside AWAITING_HITL items.
	for (let i = 0; i < jobs.length; i++) {
		const entry = jobs[i];
		if (isOutcome(entry)) {
			outcomes[i] = entry;
			continue;
		}

		const detailsCanonical = canonicalDetails(entry.details);
		// The ledger remembers a key for each action name.
		const seenKey = JSON.stringify([entry.action, entry.key]);
		const existing = seenByKey.get(seenKey);
		if (existing) {
			if (existing.detailsCanonical !== detailsCanonical) {
				outcomes[i] = errorOf('ERR_IDEMPOTENCY_CONFLICT');
				continue;
			}
			if (existing.outcome !== undefined) {
				outcomes[i] = toDuplicateOutcome(existing.outcome);
				continue;
			}
			existing.followers.push(i);
			continue;
		}

		const body = buildReserveBody(entry, newId(), settings);
		const reply = await reserveWithInFlightPoll(body, api, clock);

		let outcome: Outcome;
		if (reply === 'in_flight_timeout') {
			outcome = errorOf('IN_FLIGHT');
		} else if (reply.kind === 'stopped') {
			outcome = errorOf('STOPPED');
		} else if (reply.kind === 'unavailable') {
			outcome = errorOf('UNAVAILABLE');
		} else if (reply.kind === 'refused') {
			outcome = errorOf(reply.code, reply.message);
		} else if (reply.body.decision === 'AWAITING_HITL') {
			const expiresInMs = typeof reply.body.expiresInMs === 'number' ? reply.body.expiresInMs : 0;
			const seenRecord: SeenKey = { detailsCanonical, followers: [] };
			seenByKey.set(seenKey, seenRecord);
			pending.push({
				index: i,
				job: entry,
				body,
				actionId: String(reply.body.actionId),
				expiresAt: clock.now() + expiresInMs,
				seen: seenRecord,
			});
			continue;
		} else if (reply.body.decision === 'REPLAY') {
			outcome = parseReplay(reply.body);
		} else if (reply.body.decision === 'PROCEED') {
			outcome = await executeJob(entry, String(reply.body.actionId), api, clock);
		} else {
			outcome = errorOf('UNAVAILABLE');
		}

		if (outcome.kind === 'done') {
			seenByKey.set(seenKey, { detailsCanonical, outcome, followers: [] });
			outcomes[i] = outcome;
			continue;
		}

		const category = errorCategory(outcome.code);
		if (category === 'held') {
			seenByKey.set(seenKey, { detailsCanonical, outcome, followers: [] });
			outcomes[i] = outcome;
			continue;
		}

		if (category === 'run') {
			seenByKey.set(seenKey, { detailsCanonical, outcome, followers: [] });
			outcomes[i] = outcome;
			if (!settings.keepGoing) {
				for (const item of pending) {
					resolvePending(item, pendingError(item));
				}
				return outcomes;
			}
			continue;
		}

		// Batch-wide error
		outcomes[i] = outcome;
		for (const item of pending) {
			resolvePending(item, outcome.code === 'STOPPED' ? outcome : pendingError(item));
		}
		if (!settings.keepGoing) {
			return outcomes;
		}
		for (let j = i + 1; j < jobs.length; j++) {
			const later = jobs[j];
			outcomes[j] = isOutcome(later) ? later : outcome;
		}
		return outcomes;
	}

	if (pending.length === 0) {
		return outcomes;
	}

	// Pass 2: poll all AWAITING_HITL items under one shared batch deadline.
	if (clock.stopped()) {
		const stoppedErr = errorOf('STOPPED');
		for (const item of pending) {
			resolvePending(item, stoppedErr);
		}
		return outcomes;
	}

	if (settings.approvalWaitMs <= 0) {
		for (const item of pending) {
			resolvePending(item, pendingError(item));
		}
		return outcomes;
	}

	const batchDeadline = clock.now() + settings.approvalWaitMs;
	let delay = APPROVAL_INITIAL_DELAY_MS;
	let remaining = pending;

	while (remaining.length > 0) {
		if (clock.stopped()) {
			const stoppedErr = errorOf('STOPPED');
			for (const item of remaining) {
				resolvePending(item, stoppedErr);
			}
			break;
		}

		const left = batchDeadline - clock.now();
		if (!(left > 0)) {
			for (const item of remaining) {
				resolvePending(item, pendingError(item));
			}
			break;
		}

		await clock.sleep(Math.min(delay, left));
		if (clock.stopped()) {
			const stoppedErr = errorOf('STOPPED');
			for (const item of remaining) {
				resolvePending(item, stoppedErr);
			}
			break;
		}

		const nextRemaining: PendingItem[] = [];
		let stoppedPass2 = false;

		for (let idx = 0; idx < remaining.length; idx++) {
			const item = remaining[idx];

			const resolveUnfinished = (makeError: (p: PendingItem) => ErrorOutcome): void => {
				for (const p of nextRemaining) {
					resolvePending(p, makeError(p));
				}
				for (let k = idx + 1; k < remaining.length; k++) {
					resolvePending(remaining[k], makeError(remaining[k]));
				}
			};

			if (clock.stopped()) {
				const stoppedErr = errorOf('STOPPED');
				resolvePending(item, stoppedErr);
				resolveUnfinished(() => stoppedErr);
				stoppedPass2 = true;
				break;
			}

			const dec = await api.decision(item.actionId);
			if (dec.kind === 'stopped') {
				const stoppedErr = errorOf('STOPPED');
				resolvePending(item, stoppedErr);
				resolveUnfinished(() => stoppedErr);
				stoppedPass2 = true;
				break;
			}
			if (
				dec.kind === 'unavailable' ||
				(dec.kind === 'refused' && dec.code === 'ERR_RATE_LIMITED')
			) {
				nextRemaining.push(item);
				continue;
			}
			if (dec.kind === 'refused') {
				const err = errorOf(dec.code, dec.message);
				resolvePending(item, err);
				if (errorCategory(err.code) === 'batch') {
					resolveUnfinished((p) => (settings.keepGoing ? err : pendingError(p)));
					stoppedPass2 = true;
					break;
				}
				continue;
			}
			if (dec.body.state === 'pending') {
				nextRemaining.push(item);
				continue;
			}

			// Decision moved out of pending: re-reserve with the exact same body (same callId).
			const res = await reserveWithInFlightPoll(item.body, api, clock);
			if (res === 'in_flight_timeout') {
				resolvePending(item, errorOf('IN_FLIGHT'));
				continue;
			}
			if (res.kind === 'stopped') {
				const stoppedErr = errorOf('STOPPED');
				resolvePending(item, stoppedErr);
				resolveUnfinished(() => stoppedErr);
				stoppedPass2 = true;
				break;
			}
			if (
				res.kind === 'unavailable' ||
				(res.kind === 'refused' && res.code === 'ERR_RATE_LIMITED')
			) {
				nextRemaining.push(item);
				continue;
			}
			if (res.kind === 'refused') {
				const err = errorOf(res.code, res.message);
				resolvePending(item, err);
				if (errorCategory(err.code) === 'batch') {
					resolveUnfinished((p) => (settings.keepGoing ? err : pendingError(p)));
					stoppedPass2 = true;
					break;
				}
				continue;
			}
			if (res.body.decision === 'AWAITING_HITL') {
				if (typeof res.body.expiresInMs === 'number') {
					item.expiresAt = clock.now() + res.body.expiresInMs;
				}
				nextRemaining.push(item);
				continue;
			}
			if (res.body.decision === 'REPLAY') {
				resolvePending(item, parseReplay(res.body));
				continue;
			}
			if (res.body.decision === 'PROCEED') {
				const outcome = await executeJob(item.job, String(res.body.actionId), api, clock);
				resolvePending(item, outcome);
				if (outcome.kind === 'error') {
					if (outcome.code === 'STOPPED') {
						resolveUnfinished(() => outcome);
						stoppedPass2 = true;
						break;
					}
					if (errorCategory(outcome.code) === 'run' && !settings.keepGoing) {
						resolveUnfinished((p) => pendingError(p));
						stoppedPass2 = true;
						break;
					}
				}
				continue;
			}

			nextRemaining.push(item);
		}

		if (stoppedPass2) {
			break;
		}
		remaining = nextRemaining;
		delay = Math.min(delay * 2, APPROVAL_MAX_DELAY_MS);
	}

	return outcomes;
}
