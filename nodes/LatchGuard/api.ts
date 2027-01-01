export type HttpRequest = { method: 'GET' | 'POST'; path: string; body?: string };
/** Rejects when there is no answer. `body` is text, or JSON that n8n already parsed. */
export type Http = (request: HttpRequest) => Promise<{ status: number; body: unknown }>;
export interface Clock {
	now(): number;
	sleep(ms: number): Promise<void>;
	stopped(): boolean;
}
export type Reply =
	| { kind: 'ok'; body: Record<string, unknown> }
	| { kind: 'refused'; code: string; message: string }
	| { kind: 'unavailable' }
	| { kind: 'stopped' };
export interface Api {
	reserve(body: string): Promise<Reply>;
	decision(actionId: string): Promise<Reply>;
	commit(actionId: string, items: unknown[] | undefined): Promise<boolean>;
	fail(actionId: string, outcome: 'not_performed' | 'unknown'): Promise<boolean>;
}

type ShapeCheck = (body: Record<string, unknown>) => boolean;

const SILENCE_DELAYS_MS = [200, 400, 800];
const RATE_LIMIT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
const RATE_LIMIT_SCHEDULE_MS = [...RATE_LIMIT_DELAYS_MS, ...SILENCE_DELAYS_MS];
const MAX_COMMIT_BYTES = 262_144;
const DECISION_STATES: ReadonlySet<unknown> = new Set([
	'pending',
	'approved',
	'rejected',
	'expired',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBody(raw: unknown): Record<string, unknown> | undefined {
	if (typeof raw === 'string') {
		try {
			const parsed: unknown = JSON.parse(raw);
			return isPlainObject(parsed) ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	return isPlainObject(raw) ? raw : undefined;
}

function classify(status: number, rawBody: unknown, expects: ShapeCheck): Reply {
	const body = parseBody(rawBody);
	if (!body || typeof status !== 'number') {
		return { kind: 'unavailable' };
	}
	if (status >= 200 && status < 300) {
		return expects(body) ? { kind: 'ok', body } : { kind: 'unavailable' };
	}
	if (status >= 400 && status < 500 && isPlainObject(body.error)) {
		const { code, message } = body.error;
		if (typeof code === 'string' && code.startsWith('ERR_') && code !== 'ERR_INTERNAL') {
			return {
				kind: 'refused',
				code,
				message: typeof message === 'string' ? message : code,
			};
		}
	}
	return { kind: 'unavailable' };
}

function isRateLimited(reply: Reply): boolean {
	return reply.kind === 'refused' && reply.code === 'ERR_RATE_LIMITED';
}

function isReservation(body: Record<string, unknown>): boolean {
	if (typeof body.actionId !== 'string' || body.actionId.length === 0) {
		return false;
	}
	if (body.decision === 'PROCEED') {
		return true;
	}
	if (body.decision === 'REPLAY') {
		return typeof body.resultStored === 'boolean';
	}
	if (body.decision === 'AWAITING_HITL') {
		return (
			typeof body.expiresInMs === 'number' &&
			Number.isFinite(body.expiresInMs) &&
			body.expiresInMs >= 0
		);
	}
	return false;
}

function isDecision(body: Record<string, unknown>): boolean {
	return DECISION_STATES.has(body.state);
}

function isSettled(body: Record<string, unknown>): boolean {
	return body.ok === true;
}

function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i += 1;
			} else {
				bytes += 3;
			}
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function serializeCommitBody(items: unknown[] | undefined): string {
	if (items === undefined) {
		return '{}';
	}
	try {
		const encoded = JSON.stringify({ result: { items } });
		if (typeof encoded === 'string' && utf8ByteLength(encoded) <= MAX_COMMIT_BYTES) {
			return encoded;
		}
	} catch {
		// Fall back to empty payload when result items cannot be serialized.
	}
	return '{}';
}

export function createApi(http: Http, clock: Clock): Api {
	async function sendOnce(
		request: HttpRequest,
		expects: ShapeCheck,
		honorStop: boolean,
	): Promise<Reply> {
		if (honorStop && clock.stopped()) {
			return { kind: 'stopped' };
		}
		try {
			const response = await http(request);
			return classify(response.status, response.body, expects);
		} catch {
			return { kind: 'unavailable' };
		}
	}

	async function sendWithRateLimit(
		request: HttpRequest,
		expects: ShapeCheck,
		honorStop: boolean,
	): Promise<Reply> {
		const first = await sendOnce(request, expects, honorStop);
		if (!isRateLimited(first)) {
			return first;
		}

		let reply: Reply = first;
		for (let i = 0; i < RATE_LIMIT_SCHEDULE_MS.length; i++) {
			if (i >= RATE_LIMIT_DELAYS_MS.length && reply.kind !== 'unavailable') {
				break;
			}
			if (honorStop && clock.stopped()) {
				return { kind: 'stopped' };
			}
			await clock.sleep(RATE_LIMIT_SCHEDULE_MS[i]);
			if (honorStop && clock.stopped()) {
				return { kind: 'stopped' };
			}
			reply = await sendOnce(request, expects, honorStop);
			if (reply.kind === 'stopped') {
				return reply;
			}
			if (reply.kind !== 'unavailable' && !isRateLimited(reply)) {
				return reply;
			}
		}
		return first;
	}

	async function sendPatiently(
		request: HttpRequest,
		expects: ShapeCheck,
		honorStop: boolean,
	): Promise<Reply> {
		let reply = await sendWithRateLimit(request, expects, honorStop);
		for (const delay of SILENCE_DELAYS_MS) {
			if (reply.kind !== 'unavailable') {
				break;
			}
			if (honorStop && clock.stopped()) {
				return { kind: 'stopped' };
			}
			await clock.sleep(delay);
			if (honorStop && clock.stopped()) {
				return { kind: 'stopped' };
			}
			reply = await sendWithRateLimit(request, expects, honorStop);
		}
		return reply;
	}

	async function settle(path: string, body: string): Promise<Reply> {
		try {
			return await sendPatiently({ method: 'POST', path, body }, isSettled, false);
		} catch {
			return { kind: 'unavailable' };
		}
	}

	return {
		reserve(body: string): Promise<Reply> {
			return sendPatiently(
				{ method: 'POST', path: '/v1/actions/reserve', body },
				isReservation,
				true,
			);
		},

		decision(actionId: string): Promise<Reply> {
			return sendPatiently(
				{ method: 'GET', path: `/v1/actions/${encodeURIComponent(actionId)}/decision` },
				isDecision,
				true,
			);
		},

		async commit(actionId: string, items: unknown[] | undefined): Promise<boolean> {
			try {
				const path = `/v1/actions/${encodeURIComponent(actionId)}/commit`;
				const body = serializeCommitBody(items);
				let reply = await settle(path, body);
				if (reply.kind === 'refused' && reply.code === 'ERR_VALIDATION' && body !== '{}') {
					reply = await settle(path, '{}');
				}
				return reply.kind === 'ok';
			} catch {
				return false;
			}
		},

		async fail(actionId: string, outcome: 'not_performed' | 'unknown'): Promise<boolean> {
			try {
				const path = `/v1/actions/${encodeURIComponent(actionId)}/fail`;
				const reply = await settle(path, JSON.stringify({ outcome }));
				return reply.kind === 'ok';
			} catch {
				return false;
			}
		},
	};
}
