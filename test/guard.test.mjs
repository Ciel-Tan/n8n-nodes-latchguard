import assert from 'node:assert/strict';
import test from 'node:test';
import { runJobs as runEachJob } from '../dist/nodes/LatchGuard/guard.js';
import { errorOf } from '../dist/nodes/LatchGuard/messages.js';
import { fakeApi, fakeClock } from './fakes.mjs';

function makeSettings(overrides = {}) {
	return {
		action: 'charge_order',
		runId: 'n8n:wf1:exec1',
		approval: false,
		approvalWaitMs: 300_000,
		leaseMs: 900_000,
		storeResult: true,
		maxSteps: 10_000,
		keepGoing: false,
		...overrides,
	};
}

/** Gives what is set for each job to all of them; a job that sets its own keeps it. */
function runJobs(jobs, api, clock, newId, settings) {
	const { action, approval, leaseMs, effect, storeResult, ...rest } = settings;
	const shared = { action, approval, leaseMs, effect, storeResult };
	return runEachJob(
		jobs.map((job) => ('kind' in job ? job : { ...shared, ...job })),
		api,
		clock,
		newId,
		rest,
	);
}

function makeIds(prefix = 'call') {
	let n = 0;
	return () => `${prefix}_${++n}`;
}

function proceed(actionId) {
	return { kind: 'ok', body: { actionId, decision: 'PROCEED' } };
}

function replay(actionId, resultStored = true, result = { items: [{ ok: true }] }) {
	return {
		kind: 'ok',
		body: { actionId, decision: 'REPLAY', resultStored, ...(result !== undefined ? { result } : {}) },
	};
}

function awaiting(actionId, expiresInMs = 3_600_000) {
	return { kind: 'ok', body: { actionId, decision: 'AWAITING_HITL', expiresInMs } };
}

function refused(code, message = code) {
	return { kind: 'refused', code, message };
}

function decision(state) {
	return { kind: 'ok', body: { state } };
}

function makeJob(key, details = {}, runImpl = async () => ({ kind: 'finished', items: [{ key }] })) {
	return { key, details, run: runImpl };
}

// --- messages.ts coverage ---

test('errorOf returns non-empty message and description for every ledger code, node code, and unknown code', () => {
	const ledgerCodes = [
		'ERR_UNAUTHORIZED',
		'ERR_VALIDATION',
		'ERR_REQUEST_IN_FLIGHT',
		'ERR_IDEMPOTENCY_CONFLICT',
		'ERR_LOOP_DETECTED',
		'ERR_BUDGET_EXCEEDED',
		'ERR_QUOTA_EXCEEDED',
		'ERR_POLICY_DENIED',
		'ERR_ACTION_REJECTED',
		'ERR_APPROVAL_UNAVAILABLE',
		'ERR_RUN_STOPPED',
		'ERR_OUTCOME_UNKNOWN',
		'ERR_NOT_FOUND',
		'ERR_FORBIDDEN',
		'ERR_PLAN_LIMIT',
		'ERR_RATE_LIMITED',
		'ERR_INTERNAL',
	];
	const nodeCodes = [
		'UNAVAILABLE',
		'IN_FLIGHT',
		'APPROVAL_PENDING',
		'STOPPED',
		'NOT_PERFORMED',
		'NOT_STARTED',
		'PAUSED',
		'WORKFLOW_FAILED',
		'BAD_INPUT',
	];

	for (const code of [...ledgerCodes, ...nodeCodes]) {
		const err = errorOf(code);
		assert.equal(err.kind, 'error', code);
		assert.equal(err.code, code);
		assert.ok(typeof err.message === 'string' && err.message.trim().length > 0, `${code}: message`);
		assert.ok(
			typeof err.description === 'string' && err.description.trim().length > 0,
			`${code}: description`,
		);
	}

	const unknown = errorOf('ERR_FUTURE_SURPRISE');
	assert.equal(unknown.kind, 'error');
	assert.equal(unknown.code, 'ERR_FUTURE_SURPRISE');
	assert.ok(unknown.message.includes('ERR_FUTURE_SURPRISE'));
	assert.ok(unknown.description.trim().length > 0);
});

test('errorOf includes required operator guidance on critical codes', () => {
	const wf = errorOf('WORKFLOW_FAILED', 'Stripe 500');
	assert.ok(wf.message.includes('Stripe 500'));
	assert.match(wf.description, /may have already happened/i);
	assert.match(wf.description, /Needs you/);
	assert.match(
		wf.description,
		/Retry this workflow, not the sub-workflow: retrying the sub-workflow runs the action again without LatchGuard/i,
	);

	const pending = errorOf('APPROVAL_PENDING', 'The request expires at 2026-12-30 14:05 UTC.');
	assert.match(pending.description, /approve/i);
	assert.match(pending.description, /retry/i);
	assert.match(pending.description, /expir/i);
	assert.ok(pending.description.includes('2026-12-30 14:05 UTC'));

	const rejected = errorOf('ERR_ACTION_REJECTED');
	assert.match(rejected.message + ' ' + rejected.description, /rejected|expired/i);
	assert.match(rejected.description, /new Key/i);

	const conflict = errorOf('ERR_IDEMPOTENCY_CONFLICT');
	assert.match(conflict.message + ' ' + conflict.description, /Key/i);
	assert.match(conflict.message + ' ' + conflict.description, /Details/i);

	const loop = errorOf('ERR_LOOP_DETECTED');
	assert.match(loop.message + ' ' + loop.description, /too many times/i);
	assert.match(loop.description, /Max Steps/);
	assert.match(loop.description, /Retry On Fail/i);
});

// --- reserve payload shape & callId ---

test('reserve sends exact payload shape, conditional effectHint and approval, and fresh callId per job', async () => {
	const api = fakeApi({ reserve: [proceed('a1'), proceed('a2')] });
	const clock = fakeClock();
	const outcomes = await runJobs(
		[makeJob('ord_1', { amount: 50 }), makeJob('ord_2', { amount: 75 })],
		api,
		clock,
		makeIds('cid'),
		makeSettings(),
	);

	assert.equal(outcomes.length, 2);
	const body1 = JSON.parse(api.reserves[0]);
	const body2 = JSON.parse(api.reserves[1]);

	assert.deepEqual(body1, {
		runId: 'n8n:wf1:exec1',
		callId: 'cid_1',
		action: 'charge_order',
		args: { key: 'ord_1', details: { amount: 50 } },
		idempotencyKey: 'ord_1',
		leaseMs: 900_000,
		run: { maxSteps: 10_000 },
	});
	assert.equal('effectHint' in body1, false);
	assert.equal('approval' in body1, false);
	assert.equal(body2.callId, 'cid_2');

	// With effect and approval: true
	const api2 = fakeApi({ reserve: [proceed('a3')] });
	await runJobs(
		[makeJob('ord_3', { currency: 'USD' })],
		api2,
		fakeClock(),
		makeIds('cid'),
		makeSettings({ effect: 'payment', approval: true }),
	);
	const body3 = JSON.parse(api2.reserves[0]);
	assert.equal(body3.effectHint, 'payment');
	assert.equal(body3.approval, true);
});

// --- PROCEED, REPLAY, storeResult, commit lost ---

test('PROCEED runs once, commits items when storeResult is true, and commits undefined when false', async () => {
	let runs = 0;
	const api1 = fakeApi({ reserve: [proceed('act_1')], commit: [true] });
	const [out1] = await runJobs(
		[
			makeJob('k1', { a: 1 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ chargeId: 'ch_1' }] };
			}),
		],
		api1,
		fakeClock(),
		makeIds(),
		makeSettings({ storeResult: true }),
	);
	assert.equal(runs, 1);
	assert.deepEqual(api1.commits, [{ actionId: 'act_1', items: [{ chargeId: 'ch_1' }] }]);
	assert.deepEqual(out1, {
		kind: 'done',
		actionId: 'act_1',
		replayed: false,
		recorded: true,
		items: [{ chargeId: 'ch_1' }],
		resultStored: true,
	});

	const api2 = fakeApi({ reserve: [proceed('act_2')], commit: [true] });
	const [out2] = await runJobs(
		[
			makeJob('k2', {}, async () => {
				runs++;
				return { kind: 'finished', items: [{ chargeId: 'ch_2' }] };
			}),
		],
		api2,
		fakeClock(),
		makeIds(),
		makeSettings({ storeResult: false }),
	);
	assert.equal(runs, 2);
	assert.deepEqual(api2.commits, [{ actionId: 'act_2', items: undefined }]);
	assert.deepEqual(out2, {
		kind: 'done',
		actionId: 'act_2',
		replayed: false,
		recorded: true,
		items: [{ chargeId: 'ch_2' }],
		resultStored: false,
	});
});

test('PROCEED with lost commit still returns items with recorded: false and resultStored: false', async () => {
	let runs = 0;
	const api = fakeApi({ reserve: [proceed('act_lost')], commit: [false] });
	const [out] = await runJobs(
		[
			makeJob('k_lost', {}, async () => {
				runs++;
				return { kind: 'finished', items: [{ id: 99 }] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ storeResult: true }),
	);
	assert.equal(runs, 1);
	assert.deepEqual(out, {
		kind: 'done',
		actionId: 'act_lost',
		replayed: false,
		recorded: false,
		items: [{ id: 99 }],
		resultStored: false,
	});
});

test('REPLAY never runs sub-workflow and handles stored, unstored, empty, and malformed results', async () => {
	let runs = 0;
	const neverRun = async () => {
		runs++;
		return { kind: 'finished', items: [] };
	};
	const api = fakeApi({
		reserve: [
			replay('r1', true, { items: [{ id: 1 }, { id: 2 }] }),
			replay('r2', true, { items: [] }),
			replay('r3', false, undefined),
			replay('r4', true, { items: ['not-an-object'] }),
			replay('r5', true, { items: [null] }),
			replay('r6', true, { notItems: true }),
		],
	});

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, neverRun),
			makeJob('k2', {}, neverRun),
			makeJob('k3', {}, neverRun),
			makeJob('k4', {}, neverRun),
			makeJob('k5', {}, neverRun),
			makeJob('k6', {}, neverRun),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings(),
	);

	assert.equal(runs, 0);
	assert.deepEqual(outcomes, [
		{
			kind: 'done',
			actionId: 'r1',
			replayed: true,
			recorded: true,
			items: [{ id: 1 }, { id: 2 }],
			resultStored: true,
		},
		{
			kind: 'done',
			actionId: 'r2',
			replayed: true,
			recorded: true,
			items: [],
			resultStored: true,
		},
		{
			kind: 'done',
			actionId: 'r3',
			replayed: true,
			recorded: true,
			items: [],
			resultStored: false,
		},
		{
			kind: 'done',
			actionId: 'r4',
			replayed: true,
			recorded: true,
			items: [],
			resultStored: false,
		},
		{
			kind: 'done',
			actionId: 'r5',
			replayed: true,
			recorded: true,
			items: [],
			resultStored: false,
		},
		{
			kind: 'done',
			actionId: 'r6',
			replayed: true,
			recorded: true,
			items: [],
			resultStored: false,
		},
	]);
});

// --- ChildResult failure kinds ---

test('ChildResult failed, paused, not_performed, not_started, and unexpected throw report exact fail outcomes', async () => {
	const cases = [
		{
			result: { kind: 'failed', message: 'Card declined' },
			expectedFail: 'unknown',
			expectedCode: 'WORKFLOW_FAILED',
		},
		{
			result: { kind: 'paused' },
			expectedFail: 'unknown',
			expectedCode: 'PAUSED',
		},
		{
			result: { kind: 'not_performed' },
			expectedFail: 'not_performed',
			expectedCode: 'NOT_PERFORMED',
		},
		{
			result: { kind: 'not_started' },
			expectedFail: 'not_performed',
			expectedCode: 'NOT_STARTED',
		},
	];

	for (const tc of cases) {
		const api = fakeApi({ reserve: [proceed('act_x')] });
		const [out] = await runJobs(
			[makeJob('k', {}, async () => tc.result)],
			api,
			fakeClock(),
			makeIds(),
			makeSettings(),
		);
		assert.equal(out.kind, 'error', tc.expectedCode);
		assert.equal(out.code, tc.expectedCode);
		assert.deepEqual(api.fails, [{ actionId: 'act_x', outcome: tc.expectedFail }]);
		assert.equal(api.commits.length, 0);
	}

	// Unexpected throw from job.run()
	const apiThrow = fakeApi({ reserve: [proceed('act_throw')] });
	const [outThrow] = await runJobs(
		[
			makeJob('k_throw', {}, async () => {
				throw new Error('boom');
			}),
		],
		apiThrow,
		fakeClock(),
		makeIds(),
		makeSettings(),
	);
	assert.equal(outThrow.kind, 'error');
	assert.equal(outThrow.code, 'WORKFLOW_FAILED');
	assert.deepEqual(apiThrow.fails, [{ actionId: 'act_throw', outcome: 'unknown' }]);
});

// --- Duplicate keys in one call ---

test('a repeated key in one call never asks twice, even when the report was lost', async () => {
	let runs = 0;
	const api = fakeApi({ reserve: [proceed('a')], commit: [false] });
	const [first, second] = await runJobs(
		[
			makeJob('k', { a: 1, b: { y: 2, x: 3 } }, async () => {
				runs++;
				return { kind: 'finished', items: [{ ok: true }] };
			}),
			makeJob('k', { b: { x: 3, y: 2 }, a: 1 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ ok: false }] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings(),
	);

	assert.equal(api.reserves.length, 1);
	assert.equal(runs, 1);
	assert.deepEqual([first.recorded, second.recorded, second.replayed], [false, false, true]);
	assert.deepEqual(second.items, [{ ok: true }]);
});

test('a repeated key with other details is refused without asking and does not block later jobs', async () => {
	let runs = 0;
	const api = fakeApi({ reserve: [proceed('a1'), proceed('a3')] });
	const outcomes = await runJobs(
		[
			makeJob('k', { amount: 10 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ id: 1 }] };
			}),
			makeJob('k', { amount: 20 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ id: 2 }] };
			}),
			makeJob('k_other', { amount: 30 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ id: 3 }] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: false }),
	);

	assert.equal(api.reserves.length, 2);
	assert.equal(runs, 2);
	assert.equal(outcomes[0].kind, 'done');
	assert.equal(outcomes[1].kind, 'error');
	assert.equal(outcomes[1].code, 'ERR_IDEMPOTENCY_CONFLICT');
	assert.equal(outcomes[2].kind, 'done');
});

test('a repeated key shares the error of the first one', async () => {
	let runs = 0;
	const api = fakeApi({ reserve: [proceed('a1')] });
	const [first, second] = await runJobs(
		[
			makeJob('k', { amount: 10 }, async () => {
				runs++;
				return { kind: 'failed', message: 'gateway down' };
			}),
			makeJob('k', { amount: 10 }, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: true }),
	);

	assert.equal(api.reserves.length, 1);
	assert.equal(runs, 1);
	assert.equal(first.kind, 'error');
	assert.equal(first.code, 'WORKFLOW_FAILED');
	assert.deepEqual(second, first);
});

test('a repeated key following an AWAITING_HITL job shares its Pass 2 resolution', async () => {
	let runs = 0;
	const api = fakeApi({
		reserve: [awaiting('a1'), proceed('a1')],
		decision: [decision('approved')],
		commit: [true],
	});
	const [first, second] = await runJobs(
		[
			makeJob('k', { x: 1 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ done: 1 }] };
			}),
			makeJob('k', { x: 1 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ done: 2 }] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ approvalWaitMs: 10_000 }),
	);

	assert.equal(api.reserves.length, 2); // initial + post-approval resend for first job only
	assert.equal(runs, 1);
	assert.equal(first.kind, 'done');
	assert.equal(first.replayed, false);
	assert.equal(second.kind, 'done');
	assert.equal(second.replayed, true);
	assert.deepEqual(second.items, [{ done: 1 }]);
});

// --- ERR_REQUEST_IN_FLIGHT polling ---

test('ERR_REQUEST_IN_FLIGHT polls with 250ms doubling up to 2s using the same body and replays when done', async () => {
	let runs = 0;
	const clock = fakeClock();
	const api = fakeApi({
		reserve: [
			refused('ERR_REQUEST_IN_FLIGHT'),
			refused('ERR_REQUEST_IN_FLIGHT'),
			{ kind: 'unavailable' },
			refused('ERR_RATE_LIMITED'),
			replay('act_done', true, { items: [{ done: true }] }),
		],
	});

	const [out] = await runJobs(
		[
			makeJob('k_fly', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		clock,
		makeIds(),
		makeSettings(),
	);

	assert.equal(runs, 0);
	assert.equal(out.kind, 'done');
	assert.equal(out.replayed, true);
	assert.deepEqual(out.items, [{ done: true }]);
	assert.deepEqual(clock.sleeps, [250, 500, 1_000, 2_000]);
	assert.equal(new Set(api.reserves).size, 1);
});

test('ERR_REQUEST_IN_FLIGHT times out at 30s with IN_FLIGHT and does not block later jobs', async () => {
	let runs = 0;
	const clock = fakeClock();
	let count = 0;
	const api = fakeApi({
		reserve(body) {
			const parsed = JSON.parse(body);
			if (parsed.idempotencyKey === 'k_stuck') {
				count++;
				return refused('ERR_REQUEST_IN_FLIGHT');
			}
			return proceed('act_next');
		},
	});

	const outcomes = await runJobs(
		[
			makeJob('k_stuck', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
			makeJob('k_next', {}, async () => {
				runs++;
				return { kind: 'finished', items: [{ next: true }] };
			}),
		],
		api,
		clock,
		makeIds(),
		makeSettings({ keepGoing: false }),
	);

	assert.equal(runs, 1);
	assert.ok(count > 1);
	assert.equal(clock.now(), 30_000);
	assert.equal(outcomes.length, 2);
	assert.equal(outcomes[0].kind, 'error');
	assert.equal(outcomes[0].code, 'IN_FLIGHT');
	assert.equal(outcomes[1].kind, 'done');
});

// --- Pass 2: AWAITING_HITL batch approval ---

test('requests for approval of one batch are all opened before any wait', async () => {
	let runs = 0;
	const clock = fakeClock();
	const api = fakeApi({
		reserve: [awaiting('a1'), awaiting('a2'), awaiting('a3')],
		decision: () => decision('pending'),
	});

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
			makeJob('k2', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
			makeJob('k3', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		clock,
		makeIds(),
		makeSettings({ approvalWaitMs: 3_000 }),
	);

	assert.equal(runs, 0);
	assert.deepEqual(
		api.calls.slice(0, 3).map((c) => c.method),
		['reserve', 'reserve', 'reserve'],
	);
	assert.equal(api.calls[3].method, 'decision');
	assert.equal(outcomes.length, 3);
	for (const out of outcomes) {
		assert.equal(out.kind, 'error');
		assert.equal(out.code, 'APPROVAL_PENDING');
	}
});

test('one approval deadline for the whole batch', async () => {
	const clock = fakeClock({ start: 10_000 });
	const api = fakeApi({
		reserve: [awaiting('a1'), awaiting('a2'), awaiting('a3')],
		decision: () => decision('pending'),
	});

	await runJobs(
		[makeJob('k1'), makeJob('k2'), makeJob('k3')],
		api,
		clock,
		makeIds(),
		makeSettings({ approvalWaitMs: 12_000 }),
	);

	assert.equal(clock.now(), 22_000); // 10_000 + 12_000 once, not 3 * 12_000
	assert.deepEqual(clock.sleeps, [1_000, 2_000, 4_000, 5_000]);
});

test('approvalWaitMs of 0 makes zero decision calls and returns APPROVAL_PENDING immediately', async () => {
	let runs = 0;
	const clock = fakeClock();
	const api = fakeApi({
		reserve: [awaiting('a1', 3_600_000)],
	});

	const [out] = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		clock,
		makeIds(),
		makeSettings({ approvalWaitMs: 0 }),
	);

	assert.equal(runs, 0);
	assert.equal(api.decisions.length, 0);
	assert.deepEqual(clock.sleeps, []);
	assert.equal(out.kind, 'error');
	assert.equal(out.code, 'APPROVAL_PENDING');
	assert.match(out.description, /expires at .* UTC/);
});

test('approved in the wait: reserved again with the same body, then run once', async () => {
	let runs = 0;
	const clock = fakeClock();
	const api = fakeApi({
		reserve: [awaiting('a1'), proceed('a1')],
		decision: [decision('pending'), decision('approved')],
		commit: [true],
	});

	const [out] = await runJobs(
		[
			makeJob('k1', { amount: 42 }, async () => {
				runs++;
				return { kind: 'finished', items: [{ paid: 42 }] };
			}),
		],
		api,
		clock,
		makeIds('cid'),
		makeSettings({ approvalWaitMs: 10_000 }),
	);

	assert.equal(runs, 1);
	assert.equal(api.reserves.length, 2);
	assert.equal(api.reserves[0], api.reserves[1]);
	assert.equal(JSON.parse(api.reserves[0]).callId, 'cid_1');
	assert.deepEqual(out, {
		kind: 'done',
		actionId: 'a1',
		replayed: false,
		recorded: true,
		items: [{ paid: 42 }],
		resultStored: true,
	});
});

test('outcomes keep the order of the jobs when an approval comes late', async () => {
	const clock = fakeClock();
	let a1Checks = 0;
	const api = fakeApi({
		reserve(body) {
			const { idempotencyKey } = JSON.parse(body);
			if (idempotencyKey === 'k1') {
				return api.reserves.filter((r) => JSON.parse(r).idempotencyKey === 'k1').length === 1
					? awaiting('a1')
					: proceed('a1');
			}
			if (idempotencyKey === 'k2') {
				return proceed('a2');
			}
			if (idempotencyKey === 'k3') {
				return api.reserves.filter((r) => JSON.parse(r).idempotencyKey === 'k3').length === 1
					? awaiting('a3')
					: proceed('a3');
			}
			throw new Error(`unexpected key ${idempotencyKey}`);
		},
		decision(actionId) {
			if (actionId === 'a3') {
				return decision('approved'); // approved first
			}
			a1Checks++;
			return a1Checks >= 2 ? decision('approved') : decision('pending'); // approved later
		},
	});

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => ({ kind: 'finished', items: [{ order: 1 }] })),
			makeJob('k2', {}, async () => ({ kind: 'finished', items: [{ order: 2 }] })),
			makeJob('k3', {}, async () => ({ kind: 'finished', items: [{ order: 3 }] })),
		],
		api,
		clock,
		makeIds(),
		makeSettings({ approvalWaitMs: 10_000 }),
	);

	assert.equal(outcomes.length, 3);
	assert.deepEqual(
		outcomes.map((o) => o.items),
		[[{ order: 1 }], [{ order: 2 }], [{ order: 3 }]],
	);
});

test('silence after "waiting for approval" never runs the job', async () => {
	let runs = 0;
	const clock = fakeClock();
	const api = fakeApi({
		reserve: [awaiting('a1'), { kind: 'unavailable' }, refused('ERR_RATE_LIMITED')],
		decision: [
			{ kind: 'unavailable' },
			refused('ERR_RATE_LIMITED'),
			decision('approved'),
			decision('approved'),
		],
	});

	const [out] = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		clock,
		makeIds(),
		makeSettings({ approvalWaitMs: 12_000 }),
	);

	assert.equal(runs, 0);
	assert.equal(out.kind, 'error');
	assert.equal(out.code, 'APPROVAL_PENDING');
});

test('rejected or expired approval during wait returns ERR_ACTION_REJECTED and does not block other pending jobs', async () => {
	let runs = 0;
	const api = fakeApi({
		reserve: [
			awaiting('a1'),
			awaiting('a2'),
			refused('ERR_ACTION_REJECTED', 'Rejected by reviewer'),
			proceed('a2'),
		],
		decision: [decision('rejected'), decision('approved')],
	});

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
			makeJob('k2', {}, async () => {
				runs++;
				return { kind: 'finished', items: [{ ok: 2 }] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ approvalWaitMs: 5_000 }),
	);

	assert.equal(runs, 1);
	assert.equal(outcomes[0].kind, 'error');
	assert.equal(outcomes[0].code, 'ERR_ACTION_REJECTED');
	assert.equal(outcomes[1].kind, 'done');
	assert.deepEqual(outcomes[1].items, [{ ok: 2 }]);
});

// --- Stop / continue rules across error categories ---

test('a held job does not block the jobs after it', async () => {
	const heldCodes = [
		'ERR_OUTCOME_UNKNOWN',
		'ERR_ACTION_REJECTED',
		'ERR_APPROVAL_UNAVAILABLE',
		'ERR_POLICY_DENIED',
	];

	for (const code of heldCodes) {
		let runs = 0;
		const api = fakeApi({ reserve: [refused(code), proceed('a2')] });
		const outcomes = await runJobs(
			[
				makeJob('k1', {}, async () => {
					runs++;
					return { kind: 'finished', items: [] };
				}),
				makeJob('k2', {}, async () => {
					runs++;
					return { kind: 'finished', items: [{ ok: true }] };
				}),
			],
			api,
			fakeClock(),
			makeIds(),
			makeSettings({ keepGoing: false }),
		);

		assert.equal(runs, 1, code);
		assert.equal(outcomes.length, 2, code);
		assert.equal(outcomes[0].kind, 'error', code);
		assert.equal(outcomes[0].code, code);
		assert.equal(outcomes[1].kind, 'done', code);
	}
});

test('a job that fails while running stops the batch and skips Pass 2', async () => {
	let runs = 0;
	const api = fakeApi({
		reserve: [awaiting('a0'), proceed('a1')],
	});

	const outcomes = await runJobs(
		[
			makeJob('k0', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'failed', message: 'provider timeout' };
			}),
			makeJob('k2', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: false }),
	);

	assert.equal(api.reserves.length, 2); // k0 + k1; k2 not reached
	assert.equal(api.decisions.length, 0); // Pass 2 skipped
	assert.equal(runs, 1);
	assert.equal(outcomes.length, 2);
	assert.equal(outcomes[0].kind, 'error');
	assert.equal(outcomes[0].code, 'APPROVAL_PENDING');
	assert.equal(outcomes[1].kind, 'error');
	assert.equal(outcomes[1].code, 'WORKFLOW_FAILED');
});

test('a job that fails while running continues when keepGoing is true', async () => {
	let runs = 0;
	const api = fakeApi({ reserve: [proceed('a1'), proceed('a2')] });
	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'failed', message: 'boom' };
			}),
			makeJob('k2', {}, async () => {
				runs++;
				return { kind: 'finished', items: [{ ok: 2 }] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: true }),
	);

	assert.equal(runs, 2);
	assert.equal(outcomes.length, 2);
	assert.equal(outcomes[0].code, 'WORKFLOW_FAILED');
	assert.equal(outcomes[1].kind, 'done');
});

test('batch-wide errors stop when keepGoing is false and fill remaining jobs without asking when keepGoing is true', async () => {
	const batchWideReplies = [
		{ name: 'UNAVAILABLE', reply: { kind: 'unavailable' }, code: 'UNAVAILABLE' },
		{ name: 'ERR_UNAUTHORIZED', reply: refused('ERR_UNAUTHORIZED'), code: 'ERR_UNAUTHORIZED' },
		{ name: 'ERR_FORBIDDEN', reply: refused('ERR_FORBIDDEN'), code: 'ERR_FORBIDDEN' },
		{ name: 'ERR_VALIDATION', reply: refused('ERR_VALIDATION'), code: 'ERR_VALIDATION' },
		{ name: 'ERR_RATE_LIMITED', reply: refused('ERR_RATE_LIMITED'), code: 'ERR_RATE_LIMITED' },
		{ name: 'ERR_RUN_STOPPED', reply: refused('ERR_RUN_STOPPED'), code: 'ERR_RUN_STOPPED' },
		{ name: 'ERR_LOOP_DETECTED', reply: refused('ERR_LOOP_DETECTED'), code: 'ERR_LOOP_DETECTED' },
		{
			name: 'ERR_BUDGET_EXCEEDED',
			reply: refused('ERR_BUDGET_EXCEEDED'),
			code: 'ERR_BUDGET_EXCEEDED',
		},
		{ name: 'ERR_QUOTA_EXCEEDED', reply: refused('ERR_QUOTA_EXCEEDED'), code: 'ERR_QUOTA_EXCEEDED' },
		{ name: 'ERR_PLAN_LIMIT', reply: refused('ERR_PLAN_LIMIT'), code: 'ERR_PLAN_LIMIT' },
		{ name: 'unknown code', reply: refused('ERR_NEW_LIMIT'), code: 'ERR_NEW_LIMIT' },
	];

	for (const tc of batchWideReplies) {
		// keepGoing: false -> stops immediately
		let runsFalse = 0;
		const apiFalse = fakeApi({ reserve: [tc.reply] });
		const outFalse = await runJobs(
			[
				makeJob('k1', {}, async () => {
					runsFalse++;
					return { kind: 'finished', items: [] };
				}),
				makeJob('k2', {}, async () => {
					runsFalse++;
					return { kind: 'finished', items: [] };
				}),
			],
			apiFalse,
			fakeClock(),
			makeIds(),
			makeSettings({ keepGoing: false }),
		);
		assert.equal(runsFalse, 0, `${tc.name} keepGoing=false`);
		assert.equal(apiFalse.reserves.length, 1, `${tc.name} keepGoing=false`);
		assert.equal(outFalse.length, 1, `${tc.name} keepGoing=false`);
		assert.equal(outFalse[0].code, tc.code, `${tc.name} keepGoing=false`);

		// keepGoing: true -> fills remaining jobs without calling reserve again
		let runsTrue = 0;
		const apiTrue = fakeApi({ reserve: [tc.reply] });
		const outTrue = await runJobs(
			[
				makeJob('k1', {}, async () => {
					runsTrue++;
					return { kind: 'finished', items: [] };
				}),
				makeJob('k2', {}, async () => {
					runsTrue++;
					return { kind: 'finished', items: [] };
				}),
				makeJob('k3', {}, async () => {
					runsTrue++;
					return { kind: 'finished', items: [] };
				}),
			],
			apiTrue,
			fakeClock(),
			makeIds(),
			makeSettings({ keepGoing: true }),
		);
		assert.equal(runsTrue, 0, `${tc.name} keepGoing=true`);
		assert.equal(apiTrue.reserves.length, 1, `${tc.name} keepGoing=true`);
		assert.equal(outTrue.length, 3, `${tc.name} keepGoing=true`);
		assert.deepEqual(
			outTrue.map((o) => o.code),
			[tc.code, tc.code, tc.code],
			`${tc.name} keepGoing=true`,
		);
	}
});

test('batch-wide error with keepGoing true resolves earlier AWAITING_HITL jobs and skips Pass 2', async () => {
	const api = fakeApi({
		reserve: [awaiting('a0'), { kind: 'unavailable' }],
	});
	const badInput = errorOf('BAD_INPUT', 'Missing key');

	const outcomes = await runJobs(
		[makeJob('k0'), makeJob('k1'), badInput, makeJob('k3')],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: true }),
	);

	assert.equal(api.reserves.length, 2);
	assert.equal(api.decisions.length, 0);
	assert.deepEqual(
		outcomes.map((o) => o.code),
		['APPROVAL_PENDING', 'UNAVAILABLE', 'BAD_INPUT', 'UNAVAILABLE'],
	);
});

// --- BAD_INPUT ---

test('BAD_INPUT with keepGoing false runs nothing and makes zero API calls', async () => {
	let runs = 0;
	const api = fakeApi({ reserve: [proceed('a1')] });
	const bad = errorOf('BAD_INPUT', 'Key cannot be empty');

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
			bad,
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: false }),
	);

	assert.equal(runs, 0);
	assert.equal(api.reserves.length, 0);
	assert.deepEqual(outcomes, [bad]);
});

test('BAD_INPUT with keepGoing true keeps its slot and runs valid jobs', async () => {
	let runs = 0;
	const api = fakeApi({ reserve: [proceed('a1'), proceed('a3')] });
	const bad = errorOf('BAD_INPUT', 'Key cannot be empty');

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'finished', items: [{ id: 1 }] };
			}),
			bad,
			makeJob('k3', {}, async () => {
				runs++;
				return { kind: 'finished', items: [{ id: 3 }] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: true }),
	);

	assert.equal(runs, 2);
	assert.equal(api.reserves.length, 2);
	assert.equal(outcomes[0].kind, 'done');
	assert.deepEqual(outcomes[1], bad);
	assert.equal(outcomes[2].kind, 'done');
});

// --- STOPPED ---

test('stopped while waiting: nothing runs, code STOPPED', async () => {
	// Stopped during Pass 2 approval wait
	let runs1 = 0;
	const clock1 = fakeClock({
		onSleep(_ms, c) {
			c.stop();
		},
	});
	const api1 = fakeApi({
		reserve: [awaiting('a1'), awaiting('a2')],
		decision: [decision('approved'), decision('approved')],
	});

	const out1 = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs1++;
				return { kind: 'finished', items: [] };
			}),
			makeJob('k2', {}, async () => {
				runs1++;
				return { kind: 'finished', items: [] };
			}),
		],
		api1,
		clock1,
		makeIds(),
		makeSettings({ approvalWaitMs: 10_000 }),
	);

	assert.equal(runs1, 0);
	assert.equal(api1.decisions.length, 0);
	assert.deepEqual(
		out1.map((o) => o.code),
		['STOPPED', 'STOPPED'],
	);

	// Stopped during ERR_REQUEST_IN_FLIGHT poll
	let runs2 = 0;
	const clock2 = fakeClock({
		onSleep(_ms, c) {
			c.stop();
		},
	});
	const api2 = fakeApi({
		reserve: [refused('ERR_REQUEST_IN_FLIGHT'), proceed('a_never')],
	});

	const out2 = await runJobs(
		[
			makeJob('k_fly', {}, async () => {
				runs2++;
				return { kind: 'finished', items: [] };
			}),
		],
		api2,
		clock2,
		makeIds(),
		makeSettings(),
	);

	assert.equal(runs2, 0);
	assert.equal(api2.reserves.length, 1);
	assert.equal(out2.length, 1);
	assert.equal(out2[0].code, 'STOPPED');
});

test('a fresh callId for each job, the same one for each resend', async () => {
	const clock = fakeClock();
	const api = fakeApi({
		reserve: [
			refused('ERR_REQUEST_IN_FLIGHT'),
			awaiting('a1'),
			proceed('a2'),
			proceed('a1'),
		],
		decision: [decision('approved')],
	});

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => ({ kind: 'finished', items: [{ id: 1 }] })),
			makeJob('k2', {}, async () => ({ kind: 'finished', items: [{ id: 2 }] })),
		],
		api,
		clock,
		makeIds('cid'),
		makeSettings({ approvalWaitMs: 10_000 }),
	);

	assert.equal(outcomes.length, 2);
	assert.equal(outcomes[0].kind, 'done');
	assert.equal(outcomes[1].kind, 'done');
	assert.equal(api.reserves.length, 4);

	// reserves[0] (initial k1), reserves[1] (in-flight retry k1), reserves[3] (post-approval k1) must be identical
	assert.equal(api.reserves[0], api.reserves[1]);
	assert.equal(api.reserves[0], api.reserves[3]);
	assert.equal(JSON.parse(api.reserves[0]).callId, 'cid_1');
	// reserves[2] (k2) has a distinct fresh callId
	assert.equal(JSON.parse(api.reserves[2]).callId, 'cid_2');
});

test('Pass 2 run failure with keepGoing false stops Pass 2 and marks remaining pending jobs APPROVAL_PENDING', async () => {
	let runs = 0;
	const api = fakeApi({
		reserve: [awaiting('a1'), awaiting('a2'), proceed('a1')],
		decision: [decision('approved')],
	});

	const outcomes = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'failed', message: 'downstream 500' };
			}),
			makeJob('k2', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ approvalWaitMs: 10_000, keepGoing: false }),
	);

	assert.equal(runs, 1);
	assert.equal(api.decisions.length, 1);
	assert.equal(outcomes[0].code, 'WORKFLOW_FAILED');
	assert.equal(outcomes[1].code, 'APPROVAL_PENDING');
});

test('empty jobs list returns empty array without calling api', async () => {
	const api = fakeApi();
	const outcomes = await runJobs([], api, fakeClock(), makeIds(), makeSettings());
	assert.deepEqual(outcomes, []);
	assert.equal(api.calls.length, 0);
});

test('PAUSED, NOT_STARTED, and NOT_PERFORMED stop on keepGoing false and continue on keepGoing true', async () => {
	const runFailureCases = [
		{ result: { kind: 'paused' }, code: 'PAUSED' },
		{ result: { kind: 'not_started' }, code: 'NOT_STARTED' },
		{ result: { kind: 'not_performed' }, code: 'NOT_PERFORMED' },
	];

	for (const tc of runFailureCases) {
		let runsFalse = 0;
		const apiFalse = fakeApi({ reserve: [proceed('a1')] });
		const outFalse = await runJobs(
			[
				makeJob('k1', {}, async () => {
					runsFalse++;
					return tc.result;
				}),
				makeJob('k2', {}, async () => {
					runsFalse++;
					return { kind: 'finished', items: [] };
				}),
			],
			apiFalse,
			fakeClock(),
			makeIds(),
			makeSettings({ keepGoing: false }),
		);
		assert.equal(runsFalse, 1, `${tc.code} keepGoing=false`);
		assert.equal(apiFalse.reserves.length, 1, `${tc.code} keepGoing=false`);
		assert.equal(outFalse.length, 1, `${tc.code} keepGoing=false`);
		assert.equal(outFalse[0].code, tc.code, `${tc.code} keepGoing=false`);

		let runsTrue = 0;
		const apiTrue = fakeApi({ reserve: [proceed('a1'), proceed('a2')] });
		const outTrue = await runJobs(
			[
				makeJob('k1', {}, async () => {
					runsTrue++;
					return tc.result;
				}),
				makeJob('k2', {}, async () => {
					runsTrue++;
					return { kind: 'finished', items: [{ ok: 2 }] };
				}),
			],
			apiTrue,
			fakeClock(),
			makeIds(),
			makeSettings({ keepGoing: true }),
		);
		assert.equal(runsTrue, 2, `${tc.code} keepGoing=true`);
		assert.equal(outTrue.length, 2, `${tc.code} keepGoing=true`);
		assert.equal(outTrue[0].code, tc.code, `${tc.code} keepGoing=true`);
		assert.equal(outTrue[1].kind, 'done', `${tc.code} keepGoing=true`);
	}
});

test('Pass 1 early stop resolves both pending item and its duplicate follower without leaving holes', async () => {
	const api = fakeApi({ reserve: [awaiting('a0'), proceed('a2')] });
	const outcomes = await runJobs(
		[
			makeJob('k0', { x: 1 }),
			makeJob('k0', { x: 1 }),
			makeJob('k2', {}, async () => ({ kind: 'failed', message: 'err' })),
			makeJob('k3', {}),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ keepGoing: false }),
	);

	assert.equal(outcomes.length, 3);
	assert.deepEqual(
		outcomes.map((o) => o.code),
		['APPROVAL_PENDING', 'APPROVAL_PENDING', 'WORKFLOW_FAILED'],
	);
	assert.equal(api.decisions.length, 0);
});

test('Pass 2 handles ERR_REQUEST_IN_FLIGHT after approval and resolves with REPLAY', async () => {
	let runs = 0;
	const clock = fakeClock();
	const api = fakeApi({
		reserve: [
			awaiting('a1'),
			refused('ERR_REQUEST_IN_FLIGHT'),
			replay('a1', true, { items: [{ fromOtherRun: true }] }),
		],
		decision: [decision('approved')],
	});

	const [out] = await runJobs(
		[
			makeJob('k1', {}, async () => {
				runs++;
				return { kind: 'finished', items: [] };
			}),
		],
		api,
		clock,
		makeIds('cid'),
		makeSettings({ approvalWaitMs: 5_000 }),
	);

	assert.equal(runs, 0);
	assert.equal(new Set(api.reserves).size, 1);
	assert.deepEqual(out, {
		kind: 'done',
		actionId: 'a1',
		replayed: true,
		recorded: true,
		items: [{ fromOtherRun: true }],
		resultStored: true,
	});
});


test('each job is reserved with its own action, approval, lease and effect, and a key is one job per action', async () => {
	const ran = [];
	const api = fakeApi({
		reserve: (body) => {
			const { action, approval } = JSON.parse(body);
			return approval ? awaiting(`act_${action}`) : proceed(`act_${action}`);
		},
	});
	const job = (action, approval, more = {}) => ({
		...makeJob('o1', {}, async () => {
			ran.push(action);
			return { kind: 'finished', items: [{ action }] };
		}),
		action,
		approval,
		...more,
	});

	const outcomes = await runJobs(
		[
			job('charge', false, { leaseMs: 60_000, effect: 'payment' }),
			job('refund', true, { leaseMs: 120_000 }),
			job('email', false, { storeResult: false }),
		],
		api,
		fakeClock(),
		makeIds(),
		makeSettings({ approvalWaitMs: 0 }),
	);

	assert.deepEqual(
		api.reserves.map((body) => {
			const { action, approval, leaseMs, effectHint } = JSON.parse(body);
			return { action, approval, leaseMs, effectHint };
		}),
		[
			{ action: 'charge', approval: undefined, leaseMs: 60_000, effectHint: 'payment' },
			{ action: 'refund', approval: true, leaseMs: 120_000, effectHint: undefined },
			{ action: 'email', approval: undefined, leaseMs: 900_000, effectHint: undefined },
		],
	);
	assert.deepEqual(ran, ['charge', 'email']);
	assert.equal(outcomes[1].code, 'APPROVAL_PENDING');
	assert.deepEqual(api.commits, [
		{ actionId: 'act_charge', items: [{ action: 'charge' }] },
		{ actionId: 'act_email', items: undefined },
	]);
});

test('a "not performed" report that was lost does not claim the Key is released', async () => {
	for (const kind of ['not_performed', 'not_started']) {
		const api = fakeApi({ reserve: () => proceed('act_1'), fail: () => false });
		const [outcome] = await runJobs(
			[makeJob('k1', {}, async () => ({ kind }))],
			api,
			fakeClock(),
			makeIds(),
			makeSettings(),
		);
		assert.match(outcome.description, /stays held/);
		assert.doesNotMatch(outcome.description, /released/);
	}
});

test('the reason that the ledger gives is shown, and no message advises to drop the protection', () => {
	const steps = errorOf('ERR_LOOP_DETECTED', 'The run exceeded its step limit');
	assert.ok(steps.description.includes('The run exceeded its step limit'));
	assert.ok(!errorOf('ERR_LOOP_DETECTED', 'ERR_LOOP_DETECTED').description.includes('said'));

	assert.doesNotMatch(errorOf('ERR_APPROVAL_UNAVAILABLE').description, /turn off/i);
	assert.doesNotMatch(errorOf('ERR_IDEMPOTENCY_CONFLICT').description, /new Key/i);
});

test('a pending approval names the time of day at which it expires', async () => {
	const start = Date.UTC(2026, 11, 30, 13, 5);
	const [outcome] = await runJobs(
		[makeJob('k1')],
		fakeApi({ reserve: () => awaiting('act_1', 3_600_000) }),
		fakeClock({ start }),
		makeIds(),
		makeSettings({ approval: true, approvalWaitMs: 0 }),
	);
	assert.ok(outcome.description.includes('2026-12-30 14:05 UTC'));
});
