import assert from 'node:assert/strict';
import test from 'node:test';
import util from 'node:util';
import { createApi } from '../dist/nodes/LatchGuard/api.js';
import { fakeClock, fakeHttp } from './fakes.mjs';

const RESERVE_BODY = '{"runId":"run_1","action":"charge","args":{"amount":100}}';

test('reserve classifies valid 200 responses from JSON strings and parsed objects', async () => {
	const cases = [
		{
			name: 'PROCEED string',
			body: JSON.stringify({ actionId: 'act_1', decision: 'PROCEED' }),
			expected: { actionId: 'act_1', decision: 'PROCEED' },
		},
		{
			name: 'PROCEED object',
			body: { actionId: 'act_2', decision: 'PROCEED' },
			expected: { actionId: 'act_2', decision: 'PROCEED' },
		},
		{
			name: 'REPLAY with resultStored=true',
			body: JSON.stringify({
				actionId: 'act_3',
				decision: 'REPLAY',
				resultStored: true,
				result: { items: [{ id: 1 }] },
			}),
			expected: {
				actionId: 'act_3',
				decision: 'REPLAY',
				resultStored: true,
				result: { items: [{ id: 1 }] },
			},
		},
		{
			name: 'REPLAY with resultStored=false object',
			body: { actionId: 'act_4', decision: 'REPLAY', resultStored: false },
			expected: { actionId: 'act_4', decision: 'REPLAY', resultStored: false },
		},
		{
			name: 'AWAITING_HITL with expiresInMs=0',
			body: JSON.stringify({ actionId: 'act_5', decision: 'AWAITING_HITL', expiresInMs: 0 }),
			expected: { actionId: 'act_5', decision: 'AWAITING_HITL', expiresInMs: 0 },
		},
		{
			name: 'AWAITING_HITL object',
			body: { actionId: 'act_6', decision: 'AWAITING_HITL', expiresInMs: 60_000 },
			expected: { actionId: 'act_6', decision: 'AWAITING_HITL', expiresInMs: 60_000 },
		},
	];

	for (const tc of cases) {
		const clock = fakeClock();
		const http = fakeHttp([{ status: 200, body: tc.body }]);
		const api = createApi(http, clock);

		const reply = await api.reserve(RESERVE_BODY);
		assert.deepEqual(reply, { kind: 'ok', body: tc.expected }, tc.name);
		assert.deepEqual(http.requests, [
			{ method: 'POST', path: '/v1/actions/reserve', body: RESERVE_BODY },
		]);
		assert.deepEqual(clock.sleeps, []);
	}
});

test('decision classifies valid approval states and URL-encodes actionId', async () => {
	for (const state of ['pending', 'approved', 'rejected', 'expired']) {
		const clock = fakeClock();
		const http = fakeHttp([
			{ status: 200, body: state === 'pending' ? JSON.stringify({ state }) : { state } },
		]);
		const api = createApi(http, clock);

		const reply = await api.decision('act/1?x=2#frag');
		assert.deepEqual(reply, { kind: 'ok', body: { state } });
		assert.deepEqual(http.requests, [
			{ method: 'GET', path: '/v1/actions/act%2F1%3Fx%3D2%23frag/decision' },
		]);
		assert.deepEqual(clock.sleeps, []);
	}
});

test('classifies invalid 2xx, 307, 5xx, HTML, ERR_INTERNAL, and non-ERR_ codes as unavailable', async () => {
	const badResponses = [
		{ name: '200 missing actionId', status: 200, body: { decision: 'PROCEED' } },
		{ name: '200 empty actionId', status: 200, body: { actionId: '', decision: 'PROCEED' } },
		{ name: '200 unknown decision', status: 200, body: { actionId: 'a1', decision: 'ALLOW' } },
		{
			name: '200 REPLAY non-boolean resultStored',
			status: 200,
			body: { actionId: 'a1', decision: 'REPLAY', resultStored: 'yes' },
		},
		{
			name: '200 AWAITING_HITL negative expiresInMs',
			status: 200,
			body: { actionId: 'a1', decision: 'AWAITING_HITL', expiresInMs: -1 },
		},
		{
			name: '200 AWAITING_HITL NaN expiresInMs',
			status: 200,
			body: { actionId: 'a1', decision: 'AWAITING_HITL', expiresInMs: Number.NaN },
		},
		{
			name: '200 AWAITING_HITL Infinity expiresInMs',
			status: 200,
			body: { actionId: 'a1', decision: 'AWAITING_HITL', expiresInMs: Number.POSITIVE_INFINITY },
		},
		{ name: '200 HTML string', status: 200, body: '<html><body>ok</body></html>' },
		{ name: '200 invalid JSON', status: 200, body: '{not-json' },
		{ name: '200 JSON array string', status: 200, body: '[]' },
		{ name: '200 parsed array', status: 200, body: [{ actionId: 'a1', decision: 'PROCEED' }] },
		{ name: '200 null body', status: 200, body: null },
		{
			name: '307 redirect',
			status: 307,
			body: JSON.stringify({ actionId: 'a1', decision: 'PROCEED' }),
		},
		{
			name: '500 with ERR_ code',
			status: 500,
			body: JSON.stringify({ error: { code: 'ERR_QUOTA_EXCEEDED', message: 'nope' } }),
		},
		{ name: '503 HTML', status: 503, body: '<h1>Service Unavailable</h1>' },
		{
			name: '400 ERR_INTERNAL',
			status: 400,
			body: JSON.stringify({ error: { code: 'ERR_INTERNAL', message: 'boom' } }),
		},
		{
			name: '401 non-ERR_ code',
			status: 401,
			body: JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'proxy denied' } }),
		},
		{
			name: '429 proxy without error object',
			status: 429,
			body: JSON.stringify({ message: 'Too many requests' }),
		},
	];

	for (const tc of badResponses) {
		const clock = fakeClock();
		const http = fakeHttp(() => ({ status: tc.status, body: tc.body }));
		const api = createApi(http, clock);

		const reply = await api.reserve(RESERVE_BODY);
		assert.deepEqual(reply, { kind: 'unavailable' }, tc.name);
		assert.equal(http.requests.length, 4, `${tc.name}: expected 4 attempts`);
		assert.deepEqual(clock.sleeps, [200, 400, 800], tc.name);
	}
});

test('decision rejects invalid 200 shapes as unavailable', async () => {
	const clock = fakeClock();
	const http = fakeHttp(() => ({ status: 200, body: { state: 'unknown' } }));
	const api = createApi(http, clock);

	const reply = await api.decision('act_1');
	assert.deepEqual(reply, { kind: 'unavailable' });
	assert.equal(http.requests.length, 4);
	assert.deepEqual(clock.sleeps, [200, 400, 800]);
});

test('classifies 4xx with valid ERR_ error code as refused without retrying', async () => {
	const clock = fakeClock();
	const http = fakeHttp([
		{
			status: 403,
			body: JSON.stringify({
				error: { code: 'ERR_QUOTA_EXCEEDED', message: 'Monthly limit reached' },
			}),
		},
		{
			status: 409,
			body: { error: { code: 'ERR_CONFLICT' } },
		},
	]);
	const api = createApi(http, clock);

	const first = await api.reserve(RESERVE_BODY);
	assert.deepEqual(first, {
		kind: 'refused',
		code: 'ERR_QUOTA_EXCEEDED',
		message: 'Monthly limit reached',
	});

	const second = await api.reserve(RESERVE_BODY);
	assert.deepEqual(second, {
		kind: 'refused',
		code: 'ERR_CONFLICT',
		message: 'ERR_CONFLICT',
	});

	assert.equal(http.requests.length, 2);
	assert.deepEqual(clock.sleeps, []);
});

test('reserve retries 4 times on silence with 200, 400, 800 ms delays and identical body', async () => {
	const clock = fakeClock();
	const http = fakeHttp([
		new Error('socket hang up'),
		{ status: 502, body: 'bad gateway' },
		new Error('ETIMEDOUT'),
		{ status: 504, body: 'gateway timeout' },
	]);
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, { kind: 'unavailable' });
	assert.deepEqual(clock.sleeps, [200, 400, 800]);
	assert.equal(http.requests.length, 4);
	for (const req of http.requests) {
		assert.deepEqual(req, { method: 'POST', path: '/v1/actions/reserve', body: RESERVE_BODY });
	}
});

test('ERR_RATE_LIMITED waits 1s, 2s, 4s, 8s then returns refused', async () => {
	const clock = fakeClock();
	const limited = {
		status: 429,
		body: JSON.stringify({
			error: { code: 'ERR_RATE_LIMITED', message: 'Slow down' },
		}),
	};
	const http = fakeHttp([limited, limited, limited, limited, limited]);
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, {
		kind: 'refused',
		code: 'ERR_RATE_LIMITED',
		message: 'Slow down',
	});
	assert.deepEqual(clock.sleeps, [1_000, 2_000, 4_000, 8_000]);
	assert.equal(http.requests.length, 5);
	for (const req of http.requests) {
		assert.equal(req.body, RESERVE_BODY);
	}
});

test('ERR_RATE_LIMITED recovers if a retry succeeds', async () => {
	const clock = fakeClock();
	const limited = {
		status: 429,
		body: { error: { code: 'ERR_RATE_LIMITED', message: 'Too fast' } },
	};
	const http = fakeHttp([
		limited,
		limited,
		{ status: 200, body: { actionId: 'act_ok', decision: 'PROCEED' } },
	]);
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, { kind: 'ok', body: { actionId: 'act_ok', decision: 'PROCEED' } });
	assert.deepEqual(clock.sleeps, [1_000, 2_000]);
	assert.equal(http.requests.length, 3);
});

test('ERR_RATE_LIMITED followed by unavailable does silence tail and never becomes unavailable', async () => {
	const clock = fakeClock();
	const limited = {
		status: 429,
		body: { error: { code: 'ERR_RATE_LIMITED', message: 'Rate limited' } },
	};
	const http = fakeHttp([
		limited,
		limited,
		limited,
		limited,
		new Error('network blip'),
		new Error('network blip'),
		new Error('network blip'),
		new Error('network blip'),
	]);
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, {
		kind: 'refused',
		code: 'ERR_RATE_LIMITED',
		message: 'Rate limited',
	});
	assert.deepEqual(clock.sleeps, [1_000, 2_000, 4_000, 8_000, 200, 400, 800]);
	assert.equal(http.requests.length, 8);
});

test('ERR_RATE_LIMITED recovers during silence tail after a late network blip', async () => {
	const clock = fakeClock();
	const limited = {
		status: 429,
		body: { error: { code: 'ERR_RATE_LIMITED', message: 'Rate limited' } },
	};
	const http = fakeHttp([
		limited,
		limited,
		limited,
		limited,
		new Error('network blip'),
		{ status: 200, body: { actionId: 'act_late', decision: 'PROCEED' } },
	]);
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, { kind: 'ok', body: { actionId: 'act_late', decision: 'PROCEED' } });
	assert.deepEqual(clock.sleeps, [1_000, 2_000, 4_000, 8_000, 200]);
	assert.equal(http.requests.length, 6);
});

test('dropped http errors with nested secrets never leak into reply', async () => {
	const clock = fakeClock();
	const secretError = new Error('request failed with Authorization: Bearer sekret');
	secretError.cause = {
		request: {
			headers: {
				authorization: 'Bearer sekret',
			},
			nested: {
				deep: {
					token: 'sekret',
				},
			},
		},
	};
	const http = fakeHttp(() => {
		throw secretError;
	});
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, { kind: 'unavailable' });
	assert.equal(util.inspect(reply, { depth: 10 }).includes('sekret'), false);
});

test('commit sends items payload and returns true only on ok:true', async () => {
	const clock = fakeClock();
	const http = fakeHttp([
		{ status: 200, body: JSON.stringify({ ok: true }) },
		{ status: 200, body: JSON.stringify({ ok: false }) },
		{ status: 200, body: JSON.stringify({ ok: false }) },
		{ status: 200, body: JSON.stringify({ ok: false }) },
		{ status: 200, body: JSON.stringify({ ok: false }) },
	]);
	const api = createApi(http, clock);

	const ok = await api.commit('act/1', [{ json: { id: 1 } }]);
	assert.equal(ok, true);
	assert.deepEqual(http.requests[0], {
		method: 'POST',
		path: '/v1/actions/act%2F1/commit',
		body: '{"result":{"items":[{"json":{"id":1}}]}}',
	});

	const notOk = await api.commit('act/2', [{ json: { id: 2 } }]);
	assert.equal(notOk, false);
	assert.deepEqual(clock.sleeps, [200, 400, 800]);
});

test('commit sends {} when items is undefined, exceeds 262144 UTF-8 bytes, or fails JSON.stringify', async () => {
	const clock = fakeClock();
	const http = fakeHttp(() => ({ status: 200, body: { ok: true } }));
	const api = createApi(http, clock);

	// 1. items is undefined
	assert.equal(await api.commit('act_undef', undefined), true);
	assert.equal(http.requests[0].body, '{}');

	// 2. Exactly 262,144 UTF-8 bytes (using 4-byte emoji to verify UTF-8 byte counting, not UTF-16 length)
	const wrapperOverhead = Buffer.byteLength('{"result":{"items":[""]}}', 'utf8');
	const exactBytes = 262_144 - wrapperOverhead;
	const emojiCount = Math.floor(exactBytes / 4);
	const remainder = exactBytes - emojiCount * 4;
	const exactString = '😀'.repeat(emojiCount) + 'a'.repeat(remainder);
	assert.equal(
		Buffer.byteLength(JSON.stringify({ result: { items: [exactString] } }), 'utf8'),
		262_144,
	);
	assert.equal(await api.commit('act_exact', [exactString]), true);
	assert.equal(http.requests[1].body, JSON.stringify({ result: { items: [exactString] } }));

	// 3. 262,145 UTF-8 bytes (1 byte over limit) falls back to {}
	const overString = exactString + 'b';
	assert.equal(
		Buffer.byteLength(JSON.stringify({ result: { items: [overString] } }), 'utf8'),
		262_145,
	);
	assert.equal(await api.commit('act_over', [overString]), true);
	assert.equal(http.requests[2].body, '{}');

	// 4. Multi-byte 3-byte UTF-8 characters over byte limit despite string length < 262,144
	const vietnamese = 'ệ'.repeat(90_000);
	assert.ok(vietnamese.length < 262_144);
	assert.ok(Buffer.byteLength(vietnamese, 'utf8') > 262_144);
	assert.equal(await api.commit('act_utf8', [vietnamese]), true);
	assert.equal(http.requests[3].body, '{}');

	// 5. Circular object throws in JSON.stringify -> falls back to {}
	const circular = {};
	circular.self = circular;
	assert.equal(await api.commit('act_circ', [circular]), true);
	assert.equal(http.requests[4].body, '{}');

	// 6. BigInt throws in JSON.stringify -> falls back to {}
	assert.equal(await api.commit('act_bigint', [1n]), true);
	assert.equal(http.requests[5].body, '{}');
});

test('commit retries with {} when ledger returns ERR_VALIDATION for non-empty payload', async () => {
	const clock = fakeClock();
	const http = fakeHttp([
		{
			status: 400,
			body: { error: { code: 'ERR_VALIDATION', message: 'Result too deeply nested' } },
		},
		{ status: 200, body: { ok: true } },
	]);
	const api = createApi(http, clock);

	const ok = await api.commit('act_val', [{ deep: true }]);
	assert.equal(ok, true);
	assert.deepEqual(http.requests, [
		{
			method: 'POST',
			path: '/v1/actions/act_val/commit',
			body: '{"result":{"items":[{"deep":true}]}}',
		},
		{
			method: 'POST',
			path: '/v1/actions/act_val/commit',
			body: '{}',
		},
	]);
	assert.deepEqual(clock.sleeps, []);
});

test('commit does not resend {} when body was already {} and ledger returns ERR_VALIDATION', async () => {
	const clock = fakeClock();
	const http = fakeHttp([
		{
			status: 400,
			body: { error: { code: 'ERR_VALIDATION', message: 'Invalid state' } },
		},
	]);
	const api = createApi(http, clock);

	const ok = await api.commit('act_empty_val', undefined);
	assert.equal(ok, false);
	assert.equal(http.requests.length, 1);
	assert.equal(http.requests[0].body, '{}');
});

test('commit and fail retry patiently, never throw, and still send when clock.stopped() is true', async () => {
	const clock = fakeClock({ stopped: true });
	const http = fakeHttp([
		new Error('drop 1'),
		{ status: 503, body: 'unavailable' },
		{ status: 200, body: { ok: true } },
		{ status: 429, body: { error: { code: 'ERR_RATE_LIMITED', message: 'slow' } } },
		{ status: 200, body: { ok: true } },
	]);
	const api = createApi(http, clock);

	const committed = await api.commit('act_stop', [{ x: 1 }]);
	assert.equal(committed, true);
	assert.deepEqual(clock.sleeps, [200, 400]);

	const failed = await api.fail('act/stop', 'not_performed');
	assert.equal(failed, true);
	assert.deepEqual(clock.sleeps, [200, 400, 1_000]);
	assert.deepEqual(http.requests[3], {
		method: 'POST',
		path: '/v1/actions/act%2Fstop/fail',
		body: '{"outcome":"not_performed"}',
	});
});

test('fail sends unknown outcome, returns false when retries fail, and never throws', async () => {
	const clock = fakeClock({ stopped: true });
	const http = fakeHttp(() => {
		throw new Error('network dead');
	});
	const api = createApi(http, clock);

	const failed = await api.fail('act_dead', 'unknown');
	assert.equal(failed, false);
	assert.equal(http.requests.length, 4);
	assert.deepEqual(clock.sleeps, [200, 400, 800]);
	assert.equal(http.requests[0].body, '{"outcome":"unknown"}');
});

test('reserve and decision return stopped without sending when clock.stopped() is true', async () => {
	const clock = fakeClock({ stopped: true });
	const http = fakeHttp(() => {
		throw new Error('should not be called');
	});
	const api = createApi(http, clock);

	assert.deepEqual(await api.reserve(RESERVE_BODY), { kind: 'stopped' });
	assert.deepEqual(await api.decision('act_1'), { kind: 'stopped' });
	assert.equal(http.requests.length, 0);
	assert.deepEqual(clock.sleeps, []);
});

test('reserve and decision stop immediately when clock stops during silence or rate-limit sleep', async () => {
	// Stops during first silence retry sleep
	const clock1 = fakeClock({
		onSleep(_ms, c) {
			c.stop();
		},
	});
	const http1 = fakeHttp([
		new Error('timeout'),
		{ status: 200, body: { actionId: 'a', decision: 'PROCEED' } },
	]);
	const api1 = createApi(http1, clock1);

	assert.deepEqual(await api1.reserve(RESERVE_BODY), { kind: 'stopped' });
	assert.equal(http1.requests.length, 1);
	assert.deepEqual(clock1.sleeps, [200]);

	// Stops during second rate-limit retry sleep
	const clock2 = fakeClock({
		onSleep(_ms, c) {
			if (c.sleeps.length === 2) {
				c.stop();
			}
		},
	});
	const limited = {
		status: 429,
		body: { error: { code: 'ERR_RATE_LIMITED', message: 'limited' } },
	};
	const http2 = fakeHttp([limited, limited, { status: 200, body: { state: 'approved' } }]);
	const api2 = createApi(http2, clock2);

	assert.deepEqual(await api2.decision('act_2'), { kind: 'stopped' });
	assert.equal(http2.requests.length, 2);
	assert.deepEqual(clock2.sleeps, [1_000, 2_000]);

	// Stops during http() before sleep is scheduled
	const clock3 = fakeClock();
	const http3 = fakeHttp([
		() => {
			clock3.stop();
			throw new Error('aborted during request');
		},
	]);
	const api3 = createApi(http3, clock3);

	assert.deepEqual(await api3.reserve(RESERVE_BODY), { kind: 'stopped' });
	assert.equal(http3.requests.length, 1);
	assert.deepEqual(clock3.sleeps, []);
});

test('silence retry transitioning into ERR_RATE_LIMITED waits out limits then returns refused', async () => {
	const clock = fakeClock();
	const limited = {
		status: 429,
		body: { error: { code: 'ERR_RATE_LIMITED', message: 'Busy' } },
	};
	const http = fakeHttp([new Error('initial drop'), limited, limited, limited, limited, limited]);
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, { kind: 'refused', code: 'ERR_RATE_LIMITED', message: 'Busy' });
	assert.deepEqual(clock.sleeps, [200, 1_000, 2_000, 4_000, 8_000]);
	assert.equal(http.requests.length, 6);
});

test('ERR_RATE_LIMITED followed by another refusal returns the new refusal immediately', async () => {
	const clock = fakeClock();
	const http = fakeHttp([
		{ status: 429, body: { error: { code: 'ERR_RATE_LIMITED', message: 'Slow down' } } },
		{ status: 403, body: { error: { code: 'ERR_QUOTA_EXCEEDED', message: 'No quota' } } },
	]);
	const api = createApi(http, clock);

	const reply = await api.reserve(RESERVE_BODY);
	assert.deepEqual(reply, { kind: 'refused', code: 'ERR_QUOTA_EXCEEDED', message: 'No quota' });
	assert.deepEqual(clock.sleeps, [1_000]);
	assert.equal(http.requests.length, 2);
});

test('commit and fail return false and never throw even if clock.sleep rejects', async () => {
	const clock = fakeClock({
		onSleep() {
			throw new Error('timer aborted');
		},
	});
	const http = fakeHttp(() => {
		throw new Error('network down');
	});
	const api = createApi(http, clock);

	assert.equal(await api.commit('act_throw', [{ a: 1 }]), false);
	assert.equal(await api.fail('act_throw', 'unknown'), false);
});
