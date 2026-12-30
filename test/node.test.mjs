import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { inspect } from 'node:util';

const require = createRequire(import.meta.url);
const { NodeOperationError } = require('n8n-workflow');

import { LatchGuard } from '../dist/nodes/LatchGuard/LatchGuard.node.js';

function createNodeContext(config = {}) {
	const items = config.items ?? [{ json: { order_id: 'ord-1' } }];
	const params = config.params ?? {};
	const credentials = config.credentials ?? {
		apiKey: 'lg_fake_secret_token',
		baseUrl: 'https://ledger.example.test/',
	};
	const httpCalls = [];
	const childCalls = [];
	const paramCalls = [];
	const runExecutionData = config.runExecutionData ?? { waitTill: undefined };
	const cancelSignal = config.cancelSignal;

	const node = {
		id: 'node-1',
		name: 'LatchGuard',
		type: config.nodeType ?? 'n8n-nodes-latchguard.latchGuard',
		typeVersion: 1,
		position: [0, 0],
		parameters: {},
	};

	const context = {
		runExecutionData,
		getInputData() {
			return items;
		},
		getNode() {
			return node;
		},
		getWorkflow() {
			return config.workflow ?? { id: 'wf-parent', name: 'Parent', active: true };
		},
		getExecutionId() {
			return 'executionId' in config ? config.executionId : 'exec-100';
		},
		continueOnFail() {
			return Boolean(config.continueOnFail);
		},
		isToolExecution() {
			return Boolean(config.isToolExecution);
		},
		getExecutionCancelSignal() {
			return cancelSignal;
		},
		async getCredentials(type) {
			assert.equal(type, 'latchGuardApi');
			return credentials;
		},
		getNodeParameter(name, itemIndex, fallback, options) {
			paramCalls.push({ name, itemIndex, options });
			const entry = params[name];
			const value = typeof entry === 'function' ? entry(itemIndex) : entry;
			return value === undefined ? fallback : value;
		},
		async executeWorkflow(workflowInfo, inputData, callbackManager, options) {
			childCalls.push({ workflowInfo, inputData, callbackManager, options });
			if (config.executeWorkflow) {
				return await config.executeWorkflow(workflowInfo, inputData, callbackManager, options);
			}
			return {
				executionId: 'sub-exec-1',
				data: [[{ json: { ok: true } }]],
			};
		},
		helpers: {
			async httpRequestWithAuthentication(credType, requestOptions) {
				assert.equal(credType, 'latchGuardApi');
				httpCalls.push(requestOptions);
				if (config.http) {
					return await config.http(requestOptions, httpCalls.length - 1);
				}
				throw new Error('Unexpected HTTP request');
			},
		},
	};

	return { context, httpCalls, childCalls, paramCalls, runExecutionData };
}

test('Review Focus 1: numeric key 1042 becomes "1042", reads workflowId.value without extractValue, forwards binary, strips binary on output', async () => {
	const node = new LatchGuard();
	const binary = { receipt: { data: 'abc', mimeType: 'application/pdf' } };
	const { context, httpCalls, childCalls, paramCalls } = createNodeContext({
		items: [{ json: { order_id: 1042, amount: 99, latchguardNotPerformed: true }, binary }],
		params: {
			action: 'charge_order',
			key: 1042,
			workflowId: { __rl: true, mode: 'list', value: 'wf-charge' },
			details: { items: [{ name: 'amount', value: 99 }] },
			options: { effect: '', maxRunMinutes: 10, maxSteps: 500 },
		},
		http(req) {
			if (req.url.endsWith('/v1/actions/reserve')) {
				return {
					statusCode: 200,
					body: JSON.stringify({ actionId: 'act-1042', decision: 'PROCEED' }),
				};
			}
			if (req.url.endsWith('/v1/actions/act-1042/commit')) {
				return { statusCode: 200, body: JSON.stringify({ ok: true }) };
			}
			throw new Error(`Unexpected URL ${req.url}`);
		},
		executeWorkflow() {
			return {
				executionId: 'sub-1042',
				data: [[{ json: { chargeId: 'ch_1042' }, binary }]],
			};
		},
	});

	const [output] = await node.execute.call(context);

	assert.equal(httpCalls.length, 2);
	assert.equal(httpCalls[0].url, 'https://ledger.example.test/v1/actions/reserve');
	assert.equal(httpCalls[0].json, false);
	assert.equal(httpCalls[0].returnFullResponse, true);
	assert.equal(httpCalls[0].ignoreHttpStatusErrors, true);
	assert.equal(httpCalls[0].disableFollowRedirect, true);
	assert.equal(httpCalls[0].timeout, 10_000);

	const reserveBody = JSON.parse(httpCalls[0].body);
	assert.equal(reserveBody.idempotencyKey, '1042');
	assert.deepEqual(reserveBody.args, { key: '1042', details: { amount: 99 } });
	assert.equal(reserveBody.runId, 'n8n:wf-parent:exec-100');
	assert.equal(reserveBody.leaseMs, 600_000);
	assert.deepEqual(reserveBody.run, { maxSteps: 500 });
	assert.equal('effectHint' in reserveBody, false);

	const wfParamCall = paramCalls.find((c) => c.name === 'workflowId');
	assert.equal(wfParamCall.options, undefined);

	assert.equal(childCalls.length, 1);
	assert.deepEqual(childCalls[0].workflowInfo, { id: 'wf-charge' });
	assert.deepEqual(childCalls[0].inputData, [
		{
			json: {
				order_id: 1042,
				amount: 99,
				latchguard: { key: '1042', details: { amount: 99 } },
			},
			binary,
			pairedItem: { item: 0 },
		},
	]);
	assert.deepEqual(childCalls[0].options, {
		parentExecution: { executionId: 'exec-100', workflowId: 'wf-parent', shouldResume: false },
	});

	assert.deepEqual(output, [
		{
			json: {
				chargeId: 'ch_1042',
				latchguard: {
					key: '1042',
					actionId: 'act-1042',
					replayed: false,
					recorded: true,
				},
			},
			pairedItem: { item: 0 },
		},
	]);
	assert.equal('binary' in output[0], false);
});

test('Review Focus 2: broken key expressions fail before calling ledger with exact itemIndex', async () => {
	const node = new LatchGuard();

	for (const badKey of ['', undefined, null, '[object Object]', 'exec-100']) {
		const { context, httpCalls, childCalls } = createNodeContext({
			items: [{ json: { order_id: 'ok-0' } }, { json: { order_id: badKey } }],
			params: {
				action: 'charge_order',
				key: (i) => (i === 0 ? 'ok-0' : badKey),
				workflowId: { value: 'wf-charge' },
			},
		});

		await assert.rejects(
			() => node.execute.call(context),
			(err) => {
				assert.ok(err instanceof NodeOperationError);
				assert.equal(err.context.itemIndex, 1);
				return true;
			},
		);
		assert.equal(httpCalls.length, 0);
		assert.equal(childCalls.length, 0);
	}
});

test('Review Focus 4: AI Agent tool execution returns readable error without error property when blocked', async () => {
	const node = new LatchGuard();
	const { context, childCalls } = createNodeContext({
		isToolExecution: true,
		continueOnFail: false,
		items: [{ json: {} }],
		params: {
			action: 'refund_order',
			key: 'ord-55',
			workflowId: { value: 'wf-refund' },
			options: { effect: 'payment' },
		},
		http() {
			return {
				statusCode: 403,
				body: JSON.stringify({
					error: { code: 'ERR_POLICY_DENIED', message: 'Denied by rule' },
				}),
			};
		},
	});

	const [output] = await node.execute.call(context);

	assert.equal(childCalls.length, 0);
	assert.equal(output.length, 1);
	assert.equal('error' in output[0], false);
	assert.deepEqual(output[0].pairedItem, { item: 0 });
	assert.deepEqual(output[0].json.latchguard, { key: 'ord-55', code: 'ERR_POLICY_DENIED' });
	assert.match(output[0].json.error, /policy denied/i);
	assert.match(output[0].json.error, /Review the policy rules/i);
});

test('Review Focus 5: continueOnFail routes failed item with NodeOperationError while valid item succeeds', async () => {
	const node = new LatchGuard();
	const { context, childCalls } = createNodeContext({
		continueOnFail: true,
		isToolExecution: false,
		items: [{ json: { id: 'a' } }, { json: { id: 'b' } }],
		params: {
			action: 'charge_order',
			key: (i) => (i === 0 ? 'k-held' : 'k-ok'),
			workflowId: { value: 'wf-charge' },
		},
		http(req) {
			if (req.url.endsWith('/v1/actions/reserve')) {
				const body = JSON.parse(req.body);
				if (body.idempotencyKey === 'k-held') {
					return {
						statusCode: 409,
						body: JSON.stringify({
							error: { code: 'ERR_OUTCOME_UNKNOWN', message: 'Unknown outcome' },
						}),
					};
				}
				return {
					statusCode: 200,
					body: JSON.stringify({ actionId: 'act-ok', decision: 'PROCEED' }),
				};
			}
			if (req.url.endsWith('/v1/actions/act-ok/commit')) {
				return { statusCode: 200, body: JSON.stringify({ ok: true }) };
			}
			throw new Error(`Unexpected URL ${req.url}`);
		},
		executeWorkflow() {
			return {
				executionId: 'sub-ok',
				data: [[{ json: { status: 'paid' } }]],
			};
		},
	});

	const [output] = await node.execute.call(context);

	assert.equal(childCalls.length, 1);
	assert.equal(output.length, 2);

	assert.ok(output[0].error instanceof NodeOperationError);
	assert.equal(output[0].error.context.itemIndex, 0);
	assert.match(output[0].error.description, /Needs you/i);
	assert.deepEqual(output[0].pairedItem, { item: 0 });
	assert.deepEqual(output[0].json.latchguard, { key: 'k-held', code: 'ERR_OUTCOME_UNKNOWN' });
	assert.equal(output[0].json.error, output[0].error.message);

	assert.equal('error' in output[1], false);
	assert.deepEqual(output[1], {
		json: {
			status: 'paid',
			latchguard: {
				key: 'k-ok',
				actionId: 'act-ok',
				replayed: false,
				recorded: true,
			},
		},
		pairedItem: { item: 1 },
	});
});

test('multi-item child output preserves pairedItem indices and empty child returns latchguard-only item', async () => {
	const node = new LatchGuard();
	const { context } = createNodeContext({
		items: [{ json: { id: 'first' } }, { json: { id: 'second' } }],
		params: {
			action: 'split_order',
			key: (i) => `ord-${i}`,
			workflowId: { value: 'wf-split' },
		},
		http(req) {
			if (req.url.endsWith('/v1/actions/reserve')) {
				const body = JSON.parse(req.body);
				return {
					statusCode: 200,
					body: JSON.stringify({ actionId: `act-${body.idempotencyKey}`, decision: 'PROCEED' }),
				};
			}
			return { statusCode: 200, body: JSON.stringify({ ok: true }) };
		},
		executeWorkflow(_info, inputData) {
			if (inputData[0].json.latchguard.key === 'ord-0') {
				return {
					executionId: 'sub-0',
					data: [[{ json: { part: 1 } }, { json: { part: 2 } }, { json: { part: 3 } }]],
				};
			}
			return { executionId: 'sub-1', data: [[]] };
		},
	});

	const [output] = await node.execute.call(context);

	assert.equal(output.length, 4);
	assert.deepEqual(output[0], {
		json: {
			part: 1,
			latchguard: { key: 'ord-0', actionId: 'act-ord-0', replayed: false, recorded: true },
		},
		pairedItem: { item: 0 },
	});
	assert.deepEqual(output[1].pairedItem, { item: 0 });
	assert.equal(output[1].json.part, 2);
	assert.deepEqual(output[2].pairedItem, { item: 0 });
	assert.equal(output[2].json.part, 3);
	assert.deepEqual(output[3], {
		json: {
			latchguard: { key: 'ord-1', actionId: 'act-ord-1', replayed: false, recorded: true },
		},
		pairedItem: { item: 1 },
	});
});

test('storeResult false commits empty object on fresh run and sets resultStored: false on unstored replay', async () => {
	const node = new LatchGuard();
	const { context, httpCalls } = createNodeContext({
		items: [{ json: { id: 'fresh' } }, { json: { id: 'replayed' } }],
		params: {
			action: 'send_email',
			key: (i) => (i === 0 ? 'k-fresh' : 'k-replayed'),
			workflowId: { value: 'wf-email' },
			options: { storeResult: false },
		},
		http(req) {
			if (req.url.endsWith('/v1/actions/reserve')) {
				const body = JSON.parse(req.body);
				if (body.idempotencyKey === 'k-fresh') {
					return {
						statusCode: 200,
						body: JSON.stringify({ actionId: 'act-fresh', decision: 'PROCEED' }),
					};
				}
				return {
					statusCode: 200,
					body: JSON.stringify({
						actionId: 'act-replayed',
						decision: 'REPLAY',
						resultStored: false,
					}),
				};
			}
			if (req.url.endsWith('/v1/actions/act-fresh/commit')) {
				return { statusCode: 200, body: JSON.stringify({ ok: true }) };
			}
			throw new Error(`Unexpected URL ${req.url}`);
		},
		executeWorkflow() {
			return {
				executionId: 'sub-email',
				data: [[{ json: { messageId: 'msg-1' } }]],
			};
		},
	});

	const [output] = await node.execute.call(context);

	const commitCall = httpCalls.find((c) => c.url.endsWith('/commit'));
	assert.equal(commitCall.body, '{}');

	assert.deepEqual(output[0], {
		json: {
			messageId: 'msg-1',
			latchguard: {
				key: 'k-fresh',
				actionId: 'act-fresh',
				replayed: false,
				recorded: true,
			},
		},
		pairedItem: { item: 0 },
	});
	assert.equal('resultStored' in output[0].json.latchguard, false);

	assert.deepEqual(output[1], {
		json: {
			latchguard: {
				key: 'k-replayed',
				actionId: 'act-replayed',
				replayed: true,
				recorded: true,
				resultStored: false,
			},
		},
		pairedItem: { item: 1 },
	});
});

test('paused sub-workflow clears runExecutionData.waitTill, reports unknown, and throws PAUSED error', async () => {
	const node = new LatchGuard();
	const waitDate = new Date('2027-01-01T00:00:00.000Z');
	const { context, httpCalls, runExecutionData } = createNodeContext({
		runExecutionData: { waitTill: waitDate },
		items: [{ json: { order: 'p-1' } }],
		params: {
			action: 'charge_order',
			key: 'p-1',
			workflowId: { value: 'wf-wait' },
		},
		http(req) {
			if (req.url.endsWith('/v1/actions/reserve')) {
				return {
					statusCode: 200,
					body: JSON.stringify({ actionId: 'act-wait', decision: 'PROCEED' }),
				};
			}
			if (req.url.endsWith('/v1/actions/act-wait/fail')) {
				return { statusCode: 200, body: JSON.stringify({ ok: true }) };
			}
			throw new Error(`Unexpected URL ${req.url}`);
		},
		executeWorkflow() {
			return {
				executionId: 'sub-wait',
				data: [[]],
				waitTill: waitDate,
			};
		},
	});

	await assert.rejects(
		() => node.execute.call(context),
		(err) => {
			assert.ok(err instanceof NodeOperationError);
			assert.match(err.message, /paused/i);
			assert.equal(err.context.itemIndex, 0);
			return true;
		},
	);

	assert.equal(runExecutionData.waitTill, undefined);
	const failCall = httpCalls.find((c) => c.url.endsWith('/fail'));
	assert.deepEqual(JSON.parse(failCall.body), { outcome: 'unknown' });
});

test('thrown HTTP errors containing API key never leak secret in thrown error or continueOnFail output', async () => {
	const node = new LatchGuard();
	const secret = 'lg_live_super_secret_key_987654321';

	function makeLeakyError() {
		const err = new Error(`Request failed with Authorization: Bearer ${secret}`);
		err.options = { headers: { Authorization: `Bearer ${secret}` } };
		err.cause = { token: secret };
		return err;
	}

	// Throw mode (!keepGoing)
	const throwCase = createNodeContext({
		credentials: { apiKey: secret, baseUrl: 'https://ledger.example.test' },
		items: [{ json: { order: 's-1' } }],
		params: {
			action: 'charge_order',
			key: 's-1',
			workflowId: { value: 'wf-charge' },
		},
		http() {
			throw makeLeakyError();
		},
	});

	let caught;
	try {
		await node.execute.call(throwCase.context);
	} catch (err) {
		caught = err;
	}
	assert.ok(caught instanceof NodeOperationError);
	assert.equal(inspect(caught, { depth: 10 }).includes(secret), false);

	// Tool / continueOnFail mode (with cancelled signal so it returns immediately without sleeping)
	const controller = new AbortController();
	let calls = 0;
	const keepGoingCase = createNodeContext({
		continueOnFail: true,
		cancelSignal: controller.signal,
		credentials: { apiKey: secret, baseUrl: 'https://ledger.example.test' },
		items: [{ json: { order: 's-2' } }],
		params: {
			action: 'charge_order',
			key: 's-2',
			workflowId: { value: 'wf-charge' },
		},
		http() {
			calls++;
			if (calls === 1) {
				controller.abort();
			}
			throw makeLeakyError();
		},
	});

	const output = await node.execute.call(keepGoingCase.context);
	assert.equal(inspect(output, { depth: 10 }).includes(secret), false);
});

test('multiple errors when !keepGoing prefer WORKFLOW_FAILED over APPROVAL_PENDING and report extra failed count', async () => {
	const node = new LatchGuard();
	const { context } = createNodeContext({
		items: [{ json: { id: 'wait' } }, { json: { id: 'boom' } }],
		params: {
			action: 'charge_order',
			key: (i) => (i === 0 ? 'k-wait' : 'k-boom'),
			workflowId: { value: 'wf-charge' },
		},
		http(req) {
			if (req.url.endsWith('/v1/actions/reserve')) {
				const body = JSON.parse(req.body);
				if (body.idempotencyKey === 'k-wait') {
					return {
						statusCode: 200,
						body: JSON.stringify({
							actionId: 'act-wait',
							decision: 'AWAITING_HITL',
							expiresInMs: 600_000,
						}),
					};
				}
				return {
					statusCode: 200,
					body: JSON.stringify({ actionId: 'act-boom', decision: 'PROCEED' }),
				};
			}
			return { statusCode: 200, body: JSON.stringify({ ok: true }) };
		},
		executeWorkflow() {
			throw new Error('Stripe timeout');
		},
	});

	await assert.rejects(
		() => node.execute.call(context),
		(err) => {
			assert.ok(err instanceof NodeOperationError);
			assert.match(err.message, /Stripe timeout/);
			assert.equal(err.context.itemIndex, 1);
			assert.match(err.description, /Retry this workflow, not the sub-workflow/);
			assert.match(err.description, /\(1 more item failed\.\)$/);
			return true;
		},
	);
});

test('missing executionId falls back to UUID in runId and maxSteps description matches design', async () => {
	const node = new LatchGuard();
	const optionsProp = node.description.properties.find((p) => p.name === 'options');
	const maxStepsProp = optionsProp.options.find((p) => p.name === 'maxSteps');
	assert.match(maxStepsProp.description, /including replayed results/);

	const { context, httpCalls } = createNodeContext({
		executionId: '',
		items: [{ json: { id: 'u-1' } }],
		params: {
			action: 'charge_order',
			key: 'u-1',
			workflowId: { value: 'wf-charge' },
		},
		http(req) {
			if (req.url.endsWith('/v1/actions/reserve')) {
				return {
					statusCode: 200,
					body: JSON.stringify({ actionId: 'act-u1', decision: 'PROCEED' }),
				};
			}
			return { statusCode: 200, body: JSON.stringify({ ok: true }) };
		},
	});

	await node.execute.call(context);
	const reserveBody = JSON.parse(httpCalls[0].body);
	assert.match(
		reserveBody.runId,
		/^n8n:wf-parent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	);
});

test('invalid action, invalid workflowId, empty input, and multiple BAD_INPUT items behave consistently', async () => {
	const node = new LatchGuard();

	// Empty input items
	const emptyCase = createNodeContext({
		items: [],
		params: { action: 'charge_order' },
	});
	const emptyOut = await node.execute.call(emptyCase.context);
	assert.deepEqual(emptyOut, [[]]);
	assert.equal(emptyCase.httpCalls.length, 0);

	// Invalid action (!keepGoing)
	for (const badAction of ['', '   ', 'a'.repeat(129)]) {
		const badActionCase = createNodeContext({
			items: [{ json: { id: 1 } }],
			params: { action: badAction, key: 'k-1', workflowId: { value: 'wf-1' } },
		});
		await assert.rejects(
			() => node.execute.call(badActionCase.context),
			(err) => {
				assert.ok(err instanceof NodeOperationError);
				assert.equal(err.context.itemIndex, 0);
				return true;
			},
		);
		assert.equal(badActionCase.httpCalls.length, 0);
	}

	// Invalid action as AI Agent tool
	const toolBadAction = createNodeContext({
		isToolExecution: true,
		items: [{ json: {} }],
		params: { action: '', key: 'k-tool', workflowId: { value: 'wf-1' } },
	});
	const [toolOut] = await node.execute.call(toolBadAction.context);
	assert.equal(toolBadAction.httpCalls.length, 0);
	assert.equal('error' in toolOut[0], false);
	assert.deepEqual(toolOut[0].json.latchguard, { key: 'k-tool', code: 'BAD_INPUT' });

	// Multiple BAD_INPUT items (!keepGoing) report true itemIndex and extra count
	const multiBad = createNodeContext({
		items: [{ json: { id: 0 } }, { json: { id: 1 } }, { json: { id: 2 } }, { json: { id: 3 } }],
		params: {
			action: 'charge_order',
			key: (i) => (i === 1 ? '' : `k-${i}`),
			workflowId: (i) => (i === 3 ? { value: '' } : { value: 'wf-1' }),
		},
	});
	await assert.rejects(
		() => node.execute.call(multiBad.context),
		(err) => {
			assert.ok(err instanceof NodeOperationError);
			assert.equal(err.context.itemIndex, 1);
			assert.match(err.description, /\(1 more item failed\.\)$/);
			return true;
		},
	);
	assert.equal(multiBad.httpCalls.length, 0);

	// continueOnFail with BAD_INPUT preserves valid key when details fail, and '' when key fails
	const badContinue = createNodeContext({
		continueOnFail: true,
		items: [{ json: { id: 0 } }, { json: { id: 1 } }],
		params: {
			action: 'charge_order',
			key: (i) => (i === 0 ? '' : 'k-valid'),
			workflowId: { value: 'wf-1' },
			details: (i) =>
				i === 1
					? {
							items: [
								{ name: 'amount', value: 10 },
								{ name: 'amount', value: 20 },
							],
						}
					: {},
		},
	});
	const [badOut] = await node.execute.call(badContinue.context);
	assert.equal(badContinue.httpCalls.length, 0);
	assert.deepEqual(badOut[0].json.latchguard, { key: '', code: 'BAD_INPUT' });
	assert.deepEqual(badOut[1].json.latchguard, { key: 'k-valid', code: 'BAD_INPUT' });
	assert.ok(badOut[0].error instanceof NodeOperationError);
	assert.ok(badOut[1].error instanceof NodeOperationError);
});

test('default baseUrl fallback, effectHint, requireApproval, and approvalWaitMinutes 0 work together', async () => {
	const node = new LatchGuard();
	const { context, httpCalls } = createNodeContext({
		credentials: { apiKey: 'lg_fake', baseUrl: '' },
		items: [{ json: { id: 'a-1' } }],
		params: {
			action: 'charge_order',
			key: 'a-1',
			workflowId: 'wf-direct',
			options: {
				effect: 'payment',
				requireApproval: true,
				approvalWaitMinutes: 0,
			},
		},
		http(req) {
			assert.equal(req.url, 'https://latchguard-api.appswharf.com/v1/actions/reserve');
			const body = JSON.parse(req.body);
			assert.equal(body.effectHint, 'payment');
			assert.equal(body.approval, true);
			return {
				statusCode: 200,
				body: JSON.stringify({
					actionId: 'act-a1',
					decision: 'AWAITING_HITL',
					expiresInMs: 3_600_000,
				}),
			};
		},
	});

	await assert.rejects(
		() => node.execute.call(context),
		(err) => {
			assert.ok(err instanceof NodeOperationError);
			assert.match(err.message, /waiting for approval/i);
			assert.equal(err.context.itemIndex, 0);
			return true;
		},
	);
	assert.equal(httpCalls.length, 1);
});

test('expressions are read for each item: a large payment later in the batch still needs approval', async () => {
	const items = [
		{ json: { id: 'o1', type: 'charge', amount: 5 } },
		{ json: { id: 'o2', type: 'charge', amount: 5000 } },
		{ json: { id: 'o1', type: 'refund', amount: 5 } },
		{ json: { id: 'o4', type: 'charge' } },
	];
	const { context, httpCalls, childCalls } = createNodeContext({
		items,
		continueOnFail: true,
		params: {
			action: (i) => items[i].json.type,
			key: (i) => items[i].json.id,
			workflowId: { value: 'wf-pay' },
			options: (i) => ({
				// n8n gives undefined for an expression that reads a missing field.
				requireApproval: items[i].json.amount === undefined ? undefined : items[i].json.amount > 100,
				maxRunMinutes: 8.2,
				approvalWaitMinutes: 0,
			}),
		},
		http(req) {
			if (!req.url.endsWith('/reserve')) return { statusCode: 200, body: { ok: true } };
			const { approval } = JSON.parse(req.body);
			return {
				statusCode: 200,
				body: approval
					? { actionId: 'act', decision: 'AWAITING_HITL', expiresInMs: 60_000 }
					: { actionId: 'act', decision: 'PROCEED' },
			};
		},
	});

	const [output] = await new LatchGuard().execute.call(context);

	const reserves = httpCalls
		.filter((call) => call.url.endsWith('/reserve'))
		.map((call) => JSON.parse(call.body));
	assert.deepEqual(
		reserves.map(({ action, idempotencyKey, approval }) => [action, idempotencyKey, approval]),
		[
			['charge', 'o1', undefined],
			['charge', 'o2', true],
			['refund', 'o1', undefined],
		],
	);
	assert.ok(reserves.every((body) => body.leaseMs === 492_000), 'the server takes whole milliseconds');
	assert.equal(childCalls.length, 2);
	assert.equal(output[1].json.latchguard.code, 'APPROVAL_PENDING');
	assert.match(output[3].json.error, /Require Approval must be true or false/);
});

test('the fields that hold for the whole execution take no expression', () => {
	const options = new LatchGuard().description.properties.find((p) => p.name === 'options').options;
	for (const name of ['maxSteps', 'approvalWaitMinutes']) {
		assert.equal(options.find((o) => o.name === name).noDataExpression, true, name);
	}
});

test('a blocked tool call tells the model not to try another Key', async () => {
	for (const code of ['ERR_IDEMPOTENCY_CONFLICT', 'ERR_ACTION_REJECTED', 'ERR_OUTCOME_UNKNOWN']) {
		const { context } = createNodeContext({
			// AI Agent 1 says it is a tool call; AI Agent 3 runs the tool as an ordinary node.
			...(code === 'ERR_ACTION_REJECTED'
				? { isToolExecution: true }
				: { nodeType: 'n8n-nodes-latchguard.latchGuardTool' }),
			params: { action: 'refund', key: '1042', workflowId: { value: 'wf' } },
			http: () => ({ statusCode: 409, body: { error: { code, message: 'Refused' } } }),
		});
		const [output] = await new LatchGuard().execute.call(context);
		assert.match(output[0].json.error, /Do not call this tool with another Key/);
	}
});

test('an option of the first item that cannot be read fails that item only, and never passes the batch on', async () => {
	const { context, childCalls } = createNodeContext({
		items: [{ json: { id: 'a' } }, { json: { id: 'b' } }],
		continueOnFail: true,
		params: {
			action: 'charge',
			key: (i) => ['a', 'b'][i],
			workflowId: { value: 'wf-pay' },
			options: (i) => {
				if (i === 0) throw new Error("Referenced node doesn't exist");
				return { maxSteps: 500 };
			},
		},
		http: (req) => ({
			statusCode: 200,
			body: req.url.endsWith('/reserve') ? { actionId: 'act', decision: 'PROCEED' } : { ok: true },
		}),
	});
	const [output] = await new LatchGuard().execute.call(context);
	assert.equal(output[0].json.latchguard.code, 'BAD_INPUT');
	assert.equal(output[1].json.latchguard.recorded, true);
	assert.equal(childCalls.length, 1);
});
