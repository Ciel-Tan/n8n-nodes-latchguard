import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(check, timeoutMs = 15_000, intervalMs = 150, label = 'condition') {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const result = await check();
		if (result) return result;
		await sleep(intervalMs);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function getRunData(exec, nodeName) {
	return exec?.parsedData?.resultData?.runData?.[nodeName] ?? [];
}

function getNodeItems(exec, nodeName, branchIndex = 0) {
	const runs = getRunData(exec, nodeName);
	if (runs.length === 0) return [];
	const lastRun = runs[runs.length - 1];
	const branch = lastRun?.data?.main?.[branchIndex];
	return Array.isArray(branch) ? branch : [];
}

function getExecutionErrorText(exec) {
	const parts = [];
	const topErr = exec?.parsedData?.resultData?.error;
	if (topErr) {
		if (topErr.message) parts.push(String(topErr.message));
		if (topErr.description) parts.push(String(topErr.description));
	}
	const runData = exec?.parsedData?.resultData?.runData ?? {};
	for (const runs of Object.values(runData)) {
		if (!Array.isArray(runs)) continue;
		for (const run of runs) {
			if (run?.error?.message) parts.push(String(run.error.message));
			if (run?.error?.description) parts.push(String(run.error.description));
		}
	}
	return parts.join(' | ');
}

function buildPayChildWorkflow(name, ledgerDockerUrl) {
	return {
		name,
		settings: {
			executionOrder: 'v1',
			saveDataErrorExecution: 'none',
			saveDataSuccessExecution: 'none',
		},
		nodes: [
			{
				id: randomUUID(),
				name: 'When Executed by Another Workflow',
				type: 'n8n-nodes-base.executeWorkflowTrigger',
				typeVersion: 1.1,
				position: [0, 0],
				parameters: { inputSource: 'passthrough' },
			},
			{
				id: randomUUID(),
				name: 'Pay',
				type: 'n8n-nodes-base.httpRequest',
				typeVersion: 4.2,
				position: [260, 0],
				parameters: {
					method: 'POST',
					url: `${ledgerDockerUrl}/pay`,
					sendBody: true,
					specifyBody: 'json',
					jsonBody: '={{ JSON.stringify({ key: $json.latchguard?.key ?? $json.order_id ?? $json.key }) }}',
					options: {},
				},
			},
		],
		connections: {
			'When Executed by Another Workflow': {
				main: [[{ node: 'Pay', type: 'main', index: 0 }]],
			},
		},
	};
}

function buildNotPerformedOnceChildWorkflow(name, ledgerDockerUrl) {
	return {
		name,
		settings: {
			executionOrder: 'v1',
			saveDataErrorExecution: 'none',
			saveDataSuccessExecution: 'none',
		},
		nodes: [
			{
				id: randomUUID(),
				name: 'When Executed by Another Workflow',
				type: 'n8n-nodes-base.executeWorkflowTrigger',
				typeVersion: 1.1,
				position: [0, 0],
				parameters: { inputSource: 'passthrough' },
			},
			{
				id: randomUUID(),
				name: 'Pay',
				type: 'n8n-nodes-base.httpRequest',
				typeVersion: 4.2,
				position: [240, 0],
				parameters: {
					method: 'POST',
					url: `${ledgerDockerUrl}/pay`,
					sendBody: true,
					specifyBody: 'json',
					jsonBody: '={{ JSON.stringify({ key: $json.latchguard?.key }) }}',
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'Decline First Attempt',
				type: 'n8n-nodes-base.code',
				typeVersion: 2,
				position: [480, 0],
				parameters: {
					jsCode:
						'const res = $input.first().json;\nif (res.count === 1) {\n  return [{ json: { latchguardNotPerformed: true } }];\n}\nreturn [{ json: res }];',
				},
			},
		],
		connections: {
			'When Executed by Another Workflow': {
				main: [[{ node: 'Pay', type: 'main', index: 0 }]],
			},
			Pay: {
				main: [[{ node: 'Decline First Attempt', type: 'main', index: 0 }]],
			},
		},
	};
}

function buildPassthroughInputChildWorkflow(name, ledgerDockerUrl) {
	return {
		name,
		settings: {
			executionOrder: 'v1',
			saveDataErrorExecution: 'none',
			saveDataSuccessExecution: 'none',
		},
		nodes: [
			{
				id: randomUUID(),
				name: 'When Executed by Another Workflow',
				type: 'n8n-nodes-base.executeWorkflowTrigger',
				typeVersion: 1.1,
				position: [0, 0],
				parameters: { inputSource: 'passthrough' },
			},
			{
				id: randomUUID(),
				name: 'Pay',
				type: 'n8n-nodes-base.httpRequest',
				typeVersion: 4.2,
				position: [240, 0],
				parameters: {
					method: 'POST',
					url: `${ledgerDockerUrl}/pay`,
					sendBody: true,
					specifyBody: 'json',
					jsonBody: '={{ JSON.stringify({ key: $json.latchguard?.key }) }}',
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'Return Original Item',
				type: 'n8n-nodes-base.code',
				typeVersion: 2,
				position: [480, 0],
				parameters: {
					jsCode:
						'const orig = $("When Executed by Another Workflow").first().json;\nreturn [{ json: orig }];',
				},
			},
		],
		connections: {
			'When Executed by Another Workflow': {
				main: [[{ node: 'Pay', type: 'main', index: 0 }]],
			},
			Pay: {
				main: [[{ node: 'Return Original Item', type: 'main', index: 0 }]],
			},
		},
	};
}

function buildWaitChildWorkflow(name, ledgerDockerUrl) {
	return {
		name,
		settings: {
			executionOrder: 'v1',
			saveDataErrorExecution: 'none',
			saveDataSuccessExecution: 'none',
		},
		nodes: [
			{
				id: randomUUID(),
				name: 'When Executed by Another Workflow',
				type: 'n8n-nodes-base.executeWorkflowTrigger',
				typeVersion: 1.1,
				position: [0, 0],
				parameters: { inputSource: 'passthrough' },
			},
			{
				id: randomUUID(),
				name: 'Pay',
				type: 'n8n-nodes-base.httpRequest',
				typeVersion: 4.2,
				position: [220, 0],
				parameters: {
					method: 'POST',
					url: `${ledgerDockerUrl}/pay`,
					sendBody: true,
					specifyBody: 'json',
					jsonBody: '={{ JSON.stringify({ key: $json.latchguard?.key }) }}',
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'Wait For Webhook',
				type: 'n8n-nodes-base.wait',
				typeVersion: 1.1,
				position: [440, 0],
				webhookId: randomUUID(),
				parameters: {
					resume: 'webhook',
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'Later',
				type: 'n8n-nodes-base.httpRequest',
				typeVersion: 4.2,
				position: [660, 0],
				parameters: {
					method: 'POST',
					url: `${ledgerDockerUrl}/later`,
					sendBody: true,
					specifyBody: 'json',
					jsonBody: '={{ JSON.stringify({ key: $json.key ?? "wait-later" }) }}',
					options: {},
				},
			},
		],
		connections: {
			'When Executed by Another Workflow': {
				main: [[{ node: 'Pay', type: 'main', index: 0 }]],
			},
			Pay: {
				main: [[{ node: 'Wait For Webhook', type: 'main', index: 0 }]],
			},
			'Wait For Webhook': {
				main: [[{ node: 'Later', type: 'main', index: 0 }]],
			},
		},
	};
}

function buildParentWorkflow({
	name,
	webhookPath,
	cred,
	childWorkflowId,
	action = 'charge_order',
	options = {},
	onError,
	downstreamNodes = [],
	downstreamConnections = {},
	latchGuardConnections,
}) {
	const lgNode = {
		id: randomUUID(),
		name: 'LatchGuard',
		type: 'CUSTOM.latchGuard',
		typeVersion: 1,
		position: [460, 0],
		credentials: {
			latchGuardApi: { id: cred.id, name: cred.name },
		},
		parameters: {
			operation: 'runOnce',
			action,
			key: '={{ $json.order_id }}',
			workflowId: { __rl: true, value: childWorkflowId, mode: 'id' },
			details: {},
			options,
		},
	};
	if (onError) {
		lgNode.onError = onError;
	}

	const connections = {
		Webhook: {
			main: [[{ node: 'Unpack Items', type: 'main', index: 0 }]],
		},
		'Unpack Items': {
			main: [[{ node: 'LatchGuard', type: 'main', index: 0 }]],
		},
		...(latchGuardConnections ? { LatchGuard: latchGuardConnections } : {}),
		...downstreamConnections,
	};

	return {
		name,
		settings: { executionOrder: 'v1' },
		nodes: [
			{
				id: randomUUID(),
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: randomUUID(),
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'onReceived',
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'Unpack Items',
				type: 'n8n-nodes-base.code',
				typeVersion: 2,
				position: [220, 0],
				parameters: {
					jsCode:
						'const body = $input.first().json.body ?? $input.first().json;\nconst list = Array.isArray(body.items) ? body.items : [body];\nreturn list.map((item) => ({ json: item }));',
				},
			},
			lgNode,
			...downstreamNodes,
		],
		connections,
	};
}

function buildAiAgentWorkflow({
	name,
	webhookPath,
	lgCred,
	openAiCred,
	childWorkflowId,
	action,
	agentVersion,
}) {
	return {
		name,
		settings: { executionOrder: 'v1' },
		nodes: [
			{
				id: randomUUID(),
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: randomUUID(),
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'onReceived',
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'AI Agent',
				type: '@n8n/n8n-nodes-langchain.agent',
				typeVersion: agentVersion,
				position: [280, 0],
				parameters: {
					promptType: 'define',
					text: '={{ $json.body.prompt }}',
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'OpenAI Chat Model',
				type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
				typeVersion: 1.2,
				position: [180, 240],
				credentials: {
					openAiApi: { id: openAiCred.id, name: openAiCred.name },
				},
				parameters: {
					model: { __rl: true, mode: 'id', value: 'gpt-4o-mini' },
					options: {},
				},
			},
			{
				id: randomUUID(),
				name: 'LatchGuard Tool',
				type: 'CUSTOM.latchGuardTool',
				typeVersion: 1,
				position: [420, 240],
				credentials: {
					latchGuardApi: { id: lgCred.id, name: lgCred.name },
				},
				parameters: {
					operation: 'runOnce',
					action,
					key: '={{ $fromAI("key", "Order key to charge", "string") }}',
					workflowId: { __rl: true, value: childWorkflowId, mode: 'id' },
					details: {},
					options: {},
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'AI Agent', type: 'main', index: 0 }]],
			},
			'OpenAI Chat Model': {
				ai_languageModel: [[{ node: 'AI Agent', type: 'ai_languageModel', index: 0 }]],
			},
			'LatchGuard Tool': {
				ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]],
			},
		},
	};
}

async function runWebhookAndWait(n8n, workflow, webhookPath, payload, timeoutMs = 45_000) {
	const existing = await n8n.listExecutions(workflow.id, 50);
	const knownIds = new Set(existing.map((e) => String(e.id)));
	const res = await n8n.triggerWebhook(webhookPath, payload);
	assert.ok(
		res.status >= 200 && res.status < 300,
		`Expected 2xx from webhook /webhook/${webhookPath}, got ${res.status}: ${res.text}`,
	);
	return await n8n.waitForNewExecution(workflow.id, knownIds, timeoutMs);
}

async function retryAndWait(n8n, workflowId, executionId, timeoutMs = 45_000) {
	const existing = await n8n.listExecutions(workflowId, 50);
	const knownIds = new Set(existing.map((e) => String(e.id)));
	const retried = await n8n.retryExecution(executionId);
	const returnedId =
		typeof retried === 'string' || typeof retried === 'number'
			? String(retried)
			: retried?.executionId
				? String(retried.executionId)
				: retried?.id
					? String(retried.id)
					: null;
	if (returnedId && returnedId !== String(executionId)) {
		return await n8n.waitForExecution(returnedId, timeoutMs);
	}
	return await n8n.waitForNewExecution(workflowId, knownIds, timeoutMs);
}

export async function createSharedResources(n8n, ledger) {
	const lgCred = await n8n.createCredential({
		name: 'LatchGuard E2E',
		type: 'latchGuardApi',
		data: {
			apiKey: ledger.apiKey,
			baseUrl: ledger.dockerUrl,
		},
	});

	// Exercise the credential Test request (GET /v1/actions/risky).
	const testResult = await n8n.testCredential({
		id: lgCred.id,
		type: 'latchGuardApi',
		data: {
			apiKey: ledger.apiKey,
			baseUrl: ledger.dockerUrl,
		},
	});
	assert.equal(testResult?.status, 'OK', `Credential test failed: ${JSON.stringify(testResult)}`);

	const openAiCred = await n8n.createCredential({
		name: 'OpenAI E2E Fake',
		type: 'openAiApi',
		data: {
			apiKey: 'sk-e2e-fake-openai-key',
			url: `${ledger.dockerUrl}/v1`,
		},
	});

	const payChild = await n8n.createWorkflow(buildPayChildWorkflow('Child: Pay', ledger.dockerUrl));
	await n8n.activateWorkflow(payChild.id, payChild.versionId);

	const notPerformedChild = await n8n.createWorkflow(
		buildNotPerformedOnceChildWorkflow('Child: Not Performed Once', ledger.dockerUrl),
	);
	await n8n.activateWorkflow(notPerformedChild.id, notPerformedChild.versionId);

	const passthroughChild = await n8n.createWorkflow(
		buildPassthroughInputChildWorkflow('Child: Passthrough Input', ledger.dockerUrl),
	);
	await n8n.activateWorkflow(passthroughChild.id, passthroughChild.versionId);

	const waitChild = await n8n.createWorkflow(buildWaitChildWorkflow('Child: Wait Webhook', ledger.dockerUrl));
	await n8n.activateWorkflow(waitChild.id, waitChild.versionId);

	return { lgCred, openAiCred, payChild, notPerformedChild, passthroughChild, waitChild };
}

export const SCENARIOS = [
	{
		name: 'duplicate-replay',
		description: 'Duplicate send after commit replays old result with replayed: true',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's01-dup';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S01 Duplicate Replay',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's01_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's01-order-1';
			const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
			assert.equal(exec1.status, 'success', `Run 1 failed: ${getExecutionErrorText(exec1)}`);
			const items1 = getNodeItems(exec1, 'LatchGuard');
			assert.equal(items1.length, 1);
			assert.equal(items1[0].json.paid, true);
			assert.equal(items1[0].json.latchguard.replayed, false);
			assert.equal(items1[0].json.latchguard.recorded, true);

			const exec2 = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
			assert.equal(exec2.status, 'success', `Run 2 failed: ${getExecutionErrorText(exec2)}`);
			const items2 = getNodeItems(exec2, 'LatchGuard');
			assert.equal(items2.length, 1);
			assert.equal(items2[0].json.latchguard.replayed, true);
			assert.equal(items2[0].json.chargeId, items1[0].json.chargeId);
			assert.equal(items2[0].json.paid, true);
			assert.equal(ledger.payCount(key), 1);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'concurrent-slow',
		description: 'Two concurrent webhooks with slow key execute /pay once',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's02-concurrent';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S02 Concurrent Slow',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's02_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 'slow-s02-1';
			const before = await n8n.listExecutions(parent.id, 20);
			const knownIds = new Set(before.map((e) => String(e.id)));

			const [res1, res2] = await Promise.all([
				n8n.triggerWebhook(webhookPath, { order_id: key }),
				n8n.triggerWebhook(webhookPath, { order_id: key }),
			]);
			assert.ok(res1.status >= 200 && res1.status < 300);
			assert.ok(res2.status >= 200 && res2.status < 300);

			const freshIds = await pollUntil(
				async () => {
					const list = await n8n.listExecutions(parent.id, 20);
					const ids = list.map((e) => String(e.id)).filter((id) => !knownIds.has(id));
					return ids.length >= 2 ? ids.slice(0, 2) : null;
				},
				20_000,
				200,
				'two concurrent executions',
			);

			const [exec1, exec2] = await Promise.all(freshIds.map((id) => n8n.waitForExecution(id, 45_000)));
			assert.equal(exec1.status, 'success', `Exec 1 failed: ${getExecutionErrorText(exec1)}`);
			assert.equal(exec2.status, 'success', `Exec 2 failed: ${getExecutionErrorText(exec2)}`);

			const item1 = getNodeItems(exec1, 'LatchGuard')[0]?.json;
			const item2 = getNodeItems(exec2, 'LatchGuard')[0]?.json;
			assert.equal(item1.chargeId, item2.chargeId);
			const replayedFlags = [item1.latchguard.replayed, item2.latchguard.replayed].sort();
			assert.deepEqual(replayedFlags, [false, true]);
			assert.equal(ledger.payCount(key), 1);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'batch-ok-bad-ok-retry',
		description: 'Batch [ok1, bad, ok2] + Retry, and same batch with On Error: Continue',
		async run({ n8n, ledger, resources }) {
			// Part A: default stop-on-error + Retry
			const webhookStop = 's03-stop';
			const parentStop = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S03 Batch Stop Retry',
					webhookPath: webhookStop,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's03_stop',
				}),
			);
			await n8n.activateWorkflow(parentStop.id, parentStop.versionId);

			const ok1 = 'ok1-s03';
			const bad = 'bad-s03';
			const ok2 = 'ok2-s03';
			const exec1 = await runWebhookAndWait(n8n, parentStop, webhookStop, {
				items: [{ order_id: ok1 }, { order_id: bad }, { order_id: ok2 }],
			});
			assert.equal(exec1.status, 'error');
			assert.equal(ledger.payCount(ok1), 1);
			assert.equal(ledger.payCount(bad), 1);
			assert.equal(ledger.payCount(ok2), 0);

			const retryExec = await retryAndWait(n8n, parentStop.id, exec1.id);
			assert.equal(retryExec.status, 'error');
			assert.equal(ledger.payCount(ok1), 1);
			assert.equal(ledger.payCount(bad), 1);
			assert.equal(ledger.payCount(ok2), 1);
			assert.match(getExecutionErrorText(retryExec), /unknown outcome/i);

			// Part B: On Error: Continue -> ok2 runs on first run
			const webhookCont = 's03-cont';
			const parentCont = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S03 Batch Continue',
					webhookPath: webhookCont,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's03_cont',
					onError: 'continueRegularOutput',
				}),
			);
			await n8n.activateWorkflow(parentCont.id, parentCont.versionId);

			const ok1c = 'ok1-s03c';
			const badc = 'bad-s03c';
			const ok2c = 'ok2-s03c';
			const contExec = await runWebhookAndWait(n8n, parentCont, webhookCont, {
				items: [{ order_id: ok1c }, { order_id: badc }, { order_id: ok2c }],
			});
			assert.equal(contExec.status, 'success', `Continue run failed: ${getExecutionErrorText(contExec)}`);
			assert.equal(ledger.payCount(ok1c), 1);
			assert.equal(ledger.payCount(badc), 1);
			assert.equal(ledger.payCount(ok2c), 1);
			const contItems = getNodeItems(contExec, 'LatchGuard');
			assert.equal(contItems.length, 3);
			assert.ok(contItems[1].json.error);

			return {
				pay: {
					[ok1]: ledger.payCount(ok1),
					[bad]: ledger.payCount(bad),
					[ok2]: ledger.payCount(ok2),
					[ok2c]: ledger.payCount(ok2c),
				},
			};
		},
	},

	{
		name: 'downstream-fail-retry',
		description: 'Downstream step fails then Retry succeeds without re-running /pay',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's04-downstream';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S04 Downstream Fail Retry',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's04_pay',
					downstreamNodes: [
						{
							id: randomUUID(),
							name: 'Downstream Step',
							type: 'n8n-nodes-base.httpRequest',
							typeVersion: 4.2,
							position: [700, 0],
							parameters: {
								method: 'POST',
								url: `${ledger.dockerUrl}/fail-once`,
								sendBody: true,
								specifyBody: 'json',
								jsonBody: '={{ JSON.stringify({ key: $json.latchguard.key }) }}',
								options: {},
							},
						},
					],
					latchGuardConnections: {
						main: [[{ node: 'Downstream Step', type: 'main', index: 0 }]],
					},
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's04-order-1';
			const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
			assert.equal(exec1.status, 'error');
			assert.equal(ledger.payCount(key), 1);

			const exec2 = await retryAndWait(n8n, parent.id, exec1.id);
			assert.equal(exec2.status, 'success', `Retry failed: ${getExecutionErrorText(exec2)}`);
			assert.equal(ledger.payCount(key), 1);
			const downstreamItems = getNodeItems(exec2, 'Downstream Step');
			assert.equal(downstreamItems[0]?.json?.downstreamOk, true);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'docker-kill-retry',
		description: 'Sudden docker kill mid-payment, Retry while IN_FLIGHT, then Retry after expireLeases()',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's05-kill';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S05 Docker Kill Retry',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's05_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 'slow-s05-kill';
			const before = await n8n.listExecutions(parent.id, 20);
			const knownIds = new Set(before.map((e) => String(e.id)));

			const payStarted = ledger.waitForPayStart(key, 20_000);
			const triggerRes = await n8n.triggerWebhook(webhookPath, { order_id: key });
			assert.ok(triggerRes.status >= 200 && triggerRes.status < 300);

			// Wait until /pay has actually received the call (sleeping 6s), then hard-kill n8n.
			await payStarted;
			assert.equal(ledger.payCount(key), 1);

			await n8n.killAndRestart();

			// Locate the crashed/interrupted execution.
			const crashedExec = await pollUntil(
				async () => {
					const list = await n8n.listExecutions(parent.id, 20);
					return list.find((e) => !knownIds.has(String(e.id))) ?? null;
				},
				15_000,
				250,
				'crashed execution after docker kill',
			);

			// Retry 1: lease is still IN_FLIGHT -> waits up to 30s -> fails with IN_FLIGHT, /pay stays 1.
			const retry1 = await retryAndWait(n8n, parent.id, crashedExec.id, 60_000);
			assert.equal(retry1.status, 'error');
			assert.match(getExecutionErrorText(retry1), /still running|in progress/i);
			assert.equal(ledger.payCount(key), 1);

			// Expire leases -> OUTCOME_UNKNOWN -> Retry 2 fails immediately, /pay STILL 1.
			ledger.expireLeases();
			const retry2 = await retryAndWait(n8n, parent.id, retry1.id, 20_000);
			assert.equal(retry2.status, 'error');
			assert.match(getExecutionErrorText(retry2), /unknown outcome/i);
			assert.equal(ledger.payCount(key), 1);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'batch-duplicate-drop-reports',
		description: 'Batch with two identical keys while reports are dropped executes /pay once',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's06-drop';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S06 Duplicate Drop Reports',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's06_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's06-dup-drop';
			// Drop all 4 attempts of the commit call (initial + 3 retries).
			ledger.dropReports(4);
			try {
				const exec = await runWebhookAndWait(n8n, parent, webhookPath, {
					items: [{ order_id: key }, { order_id: key }],
				});
				assert.equal(exec.status, 'success', `Exec failed: ${getExecutionErrorText(exec)}`);
				const items = getNodeItems(exec, 'LatchGuard');
				assert.equal(items.length, 2);
				assert.equal(items[0].json.latchguard.replayed, false);
				assert.equal(items[0].json.latchguard.recorded, false);
				assert.equal(items[1].json.latchguard.replayed, true);
				assert.equal(items[1].json.latchguard.recorded, false);
				assert.equal(ledger.payCount(key), 1);
			} finally {
				ledger.dropReports(0);
			}

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'batch-triple-same-key',
		description: 'Batch with three identical keys runs /pay once and does not trip loop breaker',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's07-triple';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S07 Triple Same Key',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's07_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's07-triple-1';
			const exec = await runWebhookAndWait(n8n, parent, webhookPath, {
				items: [{ order_id: key }, { order_id: key }, { order_id: key }],
			});
			assert.equal(exec.status, 'success', `Exec failed: ${getExecutionErrorText(exec)}`);
			const items = getNodeItems(exec, 'LatchGuard');
			assert.equal(items.length, 3);
			assert.equal(items[0].json.latchguard.replayed, false);
			assert.equal(items[1].json.latchguard.replayed, true);
			assert.equal(items[2].json.latchguard.replayed, true);
			assert.equal(ledger.payCount(key), 1);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'unpublished-child-then-publish-retry',
		description: 'Unpublished sub-workflow fails as not_started (/pay 0), then publish + Retry succeeds (/pay 1)',
		async run({ n8n, ledger, resources }) {
			const draftChild = await n8n.createWorkflow(
				buildPayChildWorkflow('Child: S08 Initially Unpublished', ledger.dockerUrl),
			);
			const webhookPath = 's08-unpub';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S08 Unpublished Child',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: draftChild.id,
					action: 's08_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's08-order-1';
			const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
			assert.equal(exec1.status, 'error');
			assert.match(getExecutionErrorText(exec1), /could not start|published/i);
			assert.equal(ledger.payCount(key), 0);

			await n8n.activateWorkflow(draftChild.id, draftChild.versionId);
			const exec2 = await retryAndWait(n8n, parent.id, exec1.id);
			assert.equal(exec2.status, 'success', `Retry after publish failed: ${getExecutionErrorText(exec2)}`);
			assert.equal(ledger.payCount(key), 1);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'not-performed-retry',
		description: 'Sub-workflow returns latchguardNotPerformed: true, then Retry (and same-run retry) runs again (/pay 2)',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's09-not-performed';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S09 Not Performed Retry',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.notPerformedChild.id,
					action: 's09_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's09-order-1';
			const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
			assert.equal(exec1.status, 'error');
			assert.match(getExecutionErrorText(exec1), /not performed/i);
			assert.equal(ledger.payCount(key), 1);

			const exec2 = await retryAndWait(n8n, parent.id, exec1.id);
			assert.equal(exec2.status, 'success', `Retry after not_performed failed: ${getExecutionErrorText(exec2)}`);
			assert.equal(ledger.payCount(key), 2);

			// Same-execution retry after not_performed (same runId, must use a fresh random callId so Rule 10 allows it).
			const sameRunPath = 's09-not-performed-same-run';
			const sameRunDef = buildParentWorkflow({
				name: 'S09 Not Performed Same Run',
				webhookPath: sameRunPath,
				cred: resources.lgCred,
				childWorkflowId: resources.notPerformedChild.id,
				action: 's09_same_run',
			});
			const lgNode = sameRunDef.nodes.find((n) => n.name === 'LatchGuard');
			lgNode.retryOnFail = true;
			lgNode.maxTries = 2;
			lgNode.waitBetweenTries = 100;
			const sameRunWf = await n8n.createWorkflow(sameRunDef);
			await n8n.activateWorkflow(sameRunWf.id, sameRunWf.versionId);

			const sameKey = 's09-same-run-1';
			const sameExec = await runWebhookAndWait(n8n, sameRunWf, sameRunPath, { order_id: sameKey });
			assert.equal(
				sameExec.status,
				'success',
				`Same-execution retry after not_performed failed: ${getExecutionErrorText(sameExec)}`,
			);
			assert.equal(ledger.payCount(sameKey), 2);

			return { pay: { [key]: ledger.payCount(key), [sameKey]: ledger.payCount(sameKey) } };
		},
	},

	{
		name: 'spoofed-not-performed-input',
		description: 'Incoming latchguardNotPerformed: true is stripped before sub-workflow; resend replays (/pay 1)',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's10-spoof';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S10 Spoofed Not Performed',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.passthroughChild.id,
					action: 's10_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's10-order-1';
			const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, {
				order_id: key,
				latchguardNotPerformed: true,
			});
			assert.equal(exec1.status, 'success', `Run 1 failed: ${getExecutionErrorText(exec1)}`);
			assert.equal(ledger.payCount(key), 1);

			const exec2 = await runWebhookAndWait(n8n, parent, webhookPath, {
				order_id: key,
				latchguardNotPerformed: true,
			});
			assert.equal(exec2.status, 'success', `Run 2 failed: ${getExecutionErrorText(exec2)}`);
			const items2 = getNodeItems(exec2, 'LatchGuard');
			assert.equal(items2[0]?.json?.latchguard?.replayed, true);
			assert.equal(ledger.payCount(key), 1);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'batch-approval-mixed',
		description: 'Batch of 3 needing approval: approve 2, reject 1 while waiting -> /pay 2',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's11-approval-batch';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S11 Batch Approval Mixed',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's11_pay',
					options: {
						requireApproval: true,
						approvalWaitMinutes: 1,
					},
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const k1 = 's11-appr-1';
			const k2 = 's11-rej-2';
			const k3 = 's11-appr-3';
			const before = await n8n.listExecutions(parent.id, 20);
			const knownIds = new Set(before.map((e) => String(e.id)));

			const res = await n8n.triggerWebhook(webhookPath, {
				items: [{ order_id: k1 }, { order_id: k2 }, { order_id: k3 }],
			});
			assert.ok(res.status >= 200 && res.status < 300);

			// All three approval requests must open concurrently before Pass 2 resolves them.
			await pollUntil(
				() => {
					const awaiting = new Set(ledger.awaitingKeys());
					return awaiting.has(k1) && awaiting.has(k2) && awaiting.has(k3);
				},
				15_000,
				150,
				'all 3 approval requests to open',
			);

			assert.equal(ledger.approve(k1), true);
			assert.equal(ledger.reject(k2), true);
			assert.equal(ledger.approve(k3), true);

			const exec = await n8n.waitForNewExecution(parent.id, knownIds, 30_000);
			assert.equal(exec.status, 'error');
			assert.match(getExecutionErrorText(exec), /rejected|expired/i);
			assert.equal(ledger.payCount(k1), 1);
			assert.equal(ledger.payCount(k2), 0);
			assert.equal(ledger.payCount(k3), 1);

			return {
				pay: {
					[k1]: ledger.payCount(k1),
					[k2]: ledger.payCount(k2),
					[k3]: ledger.payCount(k3),
				},
			};
		},
	},

	{
		name: 'approval-zero-wait-retry',
		description: 'Approval wait 0 minutes fails immediately (/pay 0), approve then Retry runs (/pay 1)',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's12-appr-zero';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S12 Approval Zero Wait Retry',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's12_pay',
					options: {
						requireApproval: true,
						approvalWaitMinutes: 0,
					},
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's12-order-1';
			const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
			assert.equal(exec1.status, 'error');
			assert.match(getExecutionErrorText(exec1), /waiting for approval/i);
			assert.equal(ledger.payCount(key), 0);

			assert.equal(ledger.approve(key), true);

			const exec2 = await retryAndWait(n8n, parent.id, exec1.id);
			assert.equal(exec2.status, 'success', `Retry after approval failed: ${getExecutionErrorText(exec2)}`);
			assert.equal(ledger.payCount(key), 1);

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	{
		name: 'paused-wait-child-retry',
		description: 'Sub-workflow pauses at Wait (resume: webhook) on batch of 2, then Retry; /later stays 0',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's13-wait-retry';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S13 Wait Child Retry',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.waitChild.id,
					action: 's13_pay',
					downstreamNodes: [
						{
							id: randomUUID(),
							name: 'Parent Later',
							type: 'n8n-nodes-base.httpRequest',
							typeVersion: 4.2,
							position: [700, 0],
							parameters: {
								method: 'POST',
								url: `${ledger.dockerUrl}/later`,
								sendBody: true,
								specifyBody: 'json',
								jsonBody: '={{ JSON.stringify({ key: $json.latchguard?.key ?? "parent-later" }) }}',
								options: {},
							},
						},
					],
					latchGuardConnections: {
						main: [[{ node: 'Parent Later', type: 'main', index: 0 }]],
					},
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const k1 = 's13-wait-1';
			const k2 = 's13-wait-2';
			const laterBefore = ledger.totalLaterCount();

			const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, {
				items: [{ order_id: k1 }, { order_id: k2 }],
			});
			assert.equal(exec1.status, 'error', `Expected error (not waiting), got ${exec1.status}`);
			assert.match(getExecutionErrorText(exec1), /paused/i);
			assert.equal(ledger.payCount(k1), 1);
			assert.equal(ledger.payCount(k2), 0);
			assert.equal(ledger.totalLaterCount() - laterBefore, 0);

			const exec2 = await retryAndWait(n8n, parent.id, exec1.id);
			assert.equal(exec2.status, 'error', `Expected error on Retry (not skipped), got ${exec2.status}`);
			assert.equal(ledger.payCount(k1), 1);
			assert.equal(ledger.payCount(k2), 1);
			assert.equal(ledger.totalLaterCount() - laterBefore, 0);

			return {
				pay: { [k1]: ledger.payCount(k1), [k2]: ledger.payCount(k2) },
				later: ledger.totalLaterCount() - laterBefore,
			};
		},
	},

	{
		name: 'paused-wait-child-continue',
		description: 'Paused Wait sub-workflow with On Error: Continue passes two items with error downstream',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's14-wait-cont';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S14 Wait Child Continue',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.waitChild.id,
					action: 's14_pay',
					onError: 'continueRegularOutput',
					downstreamNodes: [
						{
							id: randomUUID(),
							name: 'Downstream Capture',
							type: 'n8n-nodes-base.noOp',
							typeVersion: 1,
							position: [700, 0],
							parameters: {},
						},
					],
					latchGuardConnections: {
						main: [[{ node: 'Downstream Capture', type: 'main', index: 0 }]],
					},
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const k1 = 's14-wait-1';
			const k2 = 's14-wait-2';
			const laterBefore = ledger.totalLaterCount();
			const exec = await runWebhookAndWait(n8n, parent, webhookPath, {
				items: [{ order_id: k1 }, { order_id: k2 }],
			});
			assert.equal(exec.status, 'success', `Expected success with continueRegularOutput, got ${exec.status}`);
			assert.equal(ledger.payCount(k1), 1);
			assert.equal(ledger.payCount(k2), 1);
			assert.equal(ledger.totalLaterCount() - laterBefore, 0);

			const downstream = getNodeItems(exec, 'Downstream Capture');
			assert.equal(downstream.length, 2, `Expected 2 items downstream, got ${downstream.length}`);
			assert.match(String(downstream[0].json.error ?? ''), /paused/i);
			assert.match(String(downstream[1].json.error ?? ''), /paused/i);

			return {
				pay: { [k1]: ledger.payCount(k1), [k2]: ledger.payCount(k2) },
				later: ledger.totalLaterCount() - laterBefore,
			};
		},
	},

	{
		name: 'error-output-branch',
		description: 'On Error: Continue (using error output) routes ok to main branch and bad to error branch',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's15-error-branch';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S15 Error Output Branch',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's15_pay',
					onError: 'continueErrorOutput',
					downstreamNodes: [
						{
							id: randomUUID(),
							name: 'Main Branch',
							type: 'n8n-nodes-base.noOp',
							typeVersion: 1,
							position: [720, -100],
							parameters: {},
						},
						{
							id: randomUUID(),
							name: 'Error Branch',
							type: 'n8n-nodes-base.noOp',
							typeVersion: 1,
							position: [720, 120],
							parameters: {},
						},
					],
					latchGuardConnections: {
						main: [
							[{ node: 'Main Branch', type: 'main', index: 0 }],
							[{ node: 'Error Branch', type: 'main', index: 0 }],
						],
					},
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const okKey = 'ok-s15';
			const badKey = 'bad-s15';
			const exec = await runWebhookAndWait(n8n, parent, webhookPath, {
				items: [{ order_id: okKey }, { order_id: badKey }],
			});
			assert.equal(exec.status, 'success', `Error-branch run failed: ${getExecutionErrorText(exec)}`);

			const mainItems = getNodeItems(exec, 'Main Branch');
			const errItems = getNodeItems(exec, 'Error Branch');
			assert.equal(mainItems.length, 1, `Expected 1 item on main branch, got ${mainItems.length}`);
			assert.equal(mainItems[0].json.latchguard?.key, okKey);
			assert.equal(errItems.length, 1, `Expected 1 item on error branch, got ${errItems.length}`);
			assert.ok(errItems[0].json.error || errItems[0].error);
			assert.equal(ledger.payCount(okKey), 1);
			assert.equal(ledger.payCount(badKey), 1);

			return { pay: { [okKey]: ledger.payCount(okKey), [badKey]: ledger.payCount(badKey) } };
		},
	},

	{
		name: 'ledger-silenced',
		description: 'Silenced ledger fails with UNAVAILABLE and never calls /pay (0)',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's16-silence';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S16 Ledger Silenced',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: 's16_pay',
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const key = 's16-order-1';
			ledger.silence(true);
			try {
				const exec = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
				assert.equal(exec.status, 'error');
				assert.match(getExecutionErrorText(exec), /Could not reach LatchGuard/i);
				assert.equal(ledger.payCount(key), 0);
			} finally {
				ledger.silence(false);
			}

			return { pay: { [key]: ledger.payCount(key) } };
		},
	},

	// The first tells a node that it is a tool; the third, the default, runs it as an ordinary node.
	...[1.7, 3.1].flatMap((agentVersion) => [
		{
			name: `ai-agent-${agentVersion}-tool-replay`,
			description: 'AI Agent calls LatchGuard tool twice with same key: /pay 1, model reads result both times',
			async run({ n8n, ledger, resources }) {
				const webhookPath = `s17-ai-replay-${agentVersion}`;
				const parent = await n8n.createWorkflow(
					buildAiAgentWorkflow({
						name: `S17 AI Agent Replay ${agentVersion}`,
						webhookPath,
						lgCred: resources.lgCred,
						openAiCred: resources.openAiCred,
						childWorkflowId: resources.payChild.id,
						action: 's17_ai_pay',
						agentVersion,
					}),
				);
				await n8n.activateWorkflow(parent.id, parent.versionId);

				const key = `ai-s17-${agentVersion}`;
				ledger.clearLlmToolResults();

				const exec1 = await runWebhookAndWait(n8n, parent, webhookPath, {
					prompt: JSON.stringify({ key }),
				});
				assert.equal(exec1.status, 'success', `AI Run 1 failed: ${getExecutionErrorText(exec1)}`);

				const exec2 = await runWebhookAndWait(n8n, parent, webhookPath, {
					prompt: JSON.stringify({ key }),
				});
				assert.equal(exec2.status, 'success', `AI Run 2 failed: ${getExecutionErrorText(exec2)}`);

				assert.equal(ledger.payCount(key), 1);
				const toolResults = ledger.getLlmToolResults();
				assert.equal(toolResults.length, 2, `Expected 2 LLM tool results, got ${toolResults.length}`);
				assert.match(toolResults[0].content, /"paid"\s*:\s*true/);
				assert.match(toolResults[0].content, /"replayed"\s*:\s*false/);
				assert.match(toolResults[1].content, /"paid"\s*:\s*true/);
				assert.match(toolResults[1].content, /"replayed"\s*:\s*true/);

				return { pay: { [key]: ledger.payCount(key) } };
			},
		},

		{
			name: `ai-agent-${agentVersion}-tool-error`,
			description: 'AI Agent with failing sub-workflow receives readable error sentence, not empty string',
			async run({ n8n, ledger, resources }) {
				const webhookPath = `s18-ai-error-${agentVersion}`;
				const parent = await n8n.createWorkflow(
					buildAiAgentWorkflow({
						name: `S18 AI Agent Error ${agentVersion}`,
						webhookPath,
						lgCred: resources.lgCred,
						openAiCred: resources.openAiCred,
						childWorkflowId: resources.payChild.id,
						action: 's18_ai_pay',
						agentVersion,
					}),
				);
				await n8n.activateWorkflow(parent.id, parent.versionId);

				const key = `bad-ai-s18-${agentVersion}`;
				ledger.clearLlmToolResults();

				const exec = await runWebhookAndWait(n8n, parent, webhookPath, {
					prompt: JSON.stringify({ key }),
				});
				assert.equal(exec.status, 'success', `AI error run failed: ${getExecutionErrorText(exec)}`);
				assert.equal(ledger.payCount(key), 1);

				const toolResults = ledger.getLlmToolResults();
				assert.equal(toolResults.length, 1, `Expected 1 LLM tool result, got ${toolResults.length}`);
				const content = toolResults[0].content.trim();
				assert.ok(content.length > 0, 'Model received an empty tool result instead of an error sentence');
				assert.match(content, /sub-workflow failed/i);
				assert.match(content, /Do not call this tool with another Key/);

				return { pay: { [key]: ledger.payCount(key) } };
			},
		},
	]),

	{
		name: 'per-item-approval',
		description: 'Require Approval as an expression: a large or unknown amount waits, the small one runs',
		async run({ n8n, ledger, resources }) {
			const webhookPath = 's19-per-item';
			const parent = await n8n.createWorkflow(
				buildParentWorkflow({
					name: 'S19 Per Item Approval',
					webhookPath,
					cred: resources.lgCred,
					childWorkflowId: resources.payChild.id,
					action: '=s19_{{ $json.type }}',
					options: {
						requireApproval: '={{ $json.amount > 0 && $json.amount <= 100 ? false : true }}',
						approvalWaitMinutes: 0,
					},
				}),
			);
			await n8n.activateWorkflow(parent.id, parent.versionId);

			const exec = await runWebhookAndWait(n8n, parent, webhookPath, {
				items: [
					{ order_id: 's19-small', type: 'charge', amount: 5 },
					{ order_id: 's19-large', type: 'charge', amount: 5000 },
					{ order_id: 's19-missing', type: 'charge' },
					{ order_id: 's19-small', type: 'refund', amount: 5 },
				],
			});
			assert.equal(exec.status, 'error');
			assert.match(getExecutionErrorText(exec), /waiting for approval/i);
			assert.equal(ledger.payCount('s19-large'), 0, 'ran without its approval');
			assert.equal(ledger.payCount('s19-missing'), 0, 'a missing amount ran without approval');
			// The charge and the refund of one order are two actions.
			assert.equal(ledger.payCount('s19-small'), 2);

			assert.equal(ledger.approve('s19-large'), true);
			assert.equal(ledger.approve('s19-missing'), true);
			const retried = await retryAndWait(n8n, parent.id, exec.id);
			assert.equal(retried.status, 'success', getExecutionErrorText(retried));
			assert.equal(ledger.payCount('s19-large'), 1);
			assert.equal(ledger.payCount('s19-missing'), 1);
			assert.equal(ledger.payCount('s19-small'), 2);

			return { pay: { 's19-small': 2, 's19-large': 1, 's19-missing': 1 } };
		},
	},

	{
		name: 'child-continues-on-error',
		description: 'A failed payment whose node continues on error is held, never recorded as done',
		async run({ n8n, ledger, resources }) {
			const pay = {};
			for (const onError of ['continueErrorOutput', 'continueRegularOutput']) {
				const childData = buildPayChildWorkflow(`Child: ${onError}`, ledger.dockerUrl);
				childData.nodes.find((node) => node.name === 'Pay').onError = onError;
				const child = await n8n.createWorkflow(childData);
				await n8n.activateWorkflow(child.id, child.versionId);

				const webhookPath = `s20-${onError.toLowerCase()}`;
				const parent = await n8n.createWorkflow(
					buildParentWorkflow({
						name: `S20 ${onError}`,
						webhookPath,
						cred: resources.lgCred,
						childWorkflowId: child.id,
						action: 's20_pay',
					}),
				);
				await n8n.activateWorkflow(parent.id, parent.versionId);

				const key = `bad-s20-${onError}`;
				const exec = await runWebhookAndWait(n8n, parent, webhookPath, { order_id: key });
				assert.equal(exec.status, 'error', `${onError}: the failed payment was recorded as done`);
				assert.match(getExecutionErrorText(exec), /sub-workflow failed/i);

				const retried = await retryAndWait(n8n, parent.id, exec.id);
				assert.equal(retried.status, 'error');
				assert.match(getExecutionErrorText(retried), /unknown outcome/i);
				pay[key] = ledger.payCount(key);
				assert.equal(pay[key], 1);
			}
			return { pay };
		},
	},

	{
		name: 'examples',
		description: 'Import all four examples/*.json, run both flows including errors, verify zero sub-workflow executions',
		async run({ n8n, ledger, resources }) {
			function adaptExample(filename, { childWorkflowId } = {}) {
				const raw = readFileSync(path.join(repoRoot, 'examples', filename), 'utf8');
				const wf = JSON.parse(raw);
				let webhookPath = null;
				let chatWebhookId = null;

				for (const node of wf.nodes) {
					if (!node.id) {
						node.id = randomUUID();
					}
					if (node.type === 'n8n-nodes-latchguard.latchGuard') {
						node.type = 'CUSTOM.latchGuard';
						node.credentials = {
							latchGuardApi: { id: resources.lgCred.id, name: resources.lgCred.name },
						};
						if (childWorkflowId) {
							node.parameters.workflowId = { __rl: true, value: childWorkflowId, mode: 'id' };
						}
					} else if (node.type === 'n8n-nodes-latchguard.latchGuardTool') {
						node.type = 'CUSTOM.latchGuardTool';
						node.credentials = {
							latchGuardApi: { id: resources.lgCred.id, name: resources.lgCred.name },
						};
						if (childWorkflowId) {
							node.parameters.workflowId = { __rl: true, value: childWorkflowId, mode: 'id' };
						}
					} else if (node.type === '@n8n/n8n-nodes-langchain.lmChatOpenAi') {
						node.credentials = {
							openAiApi: { id: resources.openAiCred.id, name: resources.openAiCred.name },
						};
					} else if (node.type === 'n8n-nodes-base.httpRequest') {
						if (typeof node.parameters?.url === 'string' && node.parameters.url.startsWith('https://example.com/')) {
							node.parameters.url = `${ledger.dockerUrl}/pay`;
						}
					} else if (node.type === 'n8n-nodes-base.webhook') {
						if (!node.webhookId) {
							node.webhookId = randomUUID();
						}
						webhookPath = node.parameters?.path;
					} else if (node.type === '@n8n/n8n-nodes-langchain.chatTrigger') {
						if (!node.webhookId) {
							node.webhookId = randomUUID();
						}
						chatWebhookId = node.webhookId;
						node.parameters = {
							...node.parameters,
							public: true,
							mode: 'webhook',
							options: {
								...(node.parameters?.options ?? {}),
								responseMode: 'lastNode',
							},
						};
					}
				}

				return { wf, webhookPath, chatWebhookId };
			}

			// 1. Import and activate both sub-workflows first.
			const chargeOrder = await n8n.createWorkflow(adaptExample('charge-order.json').wf);
			await n8n.activateWorkflow(chargeOrder.id, chargeOrder.versionId);

			const refundOrder = await n8n.createWorkflow(adaptExample('refund-order.json').wf);
			await n8n.activateWorkflow(refundOrder.id, refundOrder.versionId);

			// 2. Import and activate both main workflows wired to their sub-workflows.
			const chargeOnceAdapted = adaptExample('charge-once.json', { childWorkflowId: chargeOrder.id });
			const chargeOnce = await n8n.createWorkflow(chargeOnceAdapted.wf);
			await n8n.activateWorkflow(chargeOnce.id, chargeOnce.versionId);

			const refundToolAdapted = adaptExample('refund-tool.json', { childWorkflowId: refundOrder.id });
			const refundTool = await n8n.createWorkflow(refundToolAdapted.wf);
			await n8n.activateWorkflow(refundTool.id, refundTool.versionId);

			// 3. Run charge-once: success, duplicate replay, and failing action.
			const chargeOkKey = 'ex-charge-ok-1';
			const chargePayload = {
				order_id: chargeOkKey,
				amount: '49.00',
				customer_email: 'buyer@example.com',
			};

			const chargeBefore1 = new Set((await n8n.listExecutions(chargeOnce.id, 50)).map((e) => String(e.id)));
			const chargeRes1 = await n8n.triggerWebhook(chargeOnceAdapted.webhookPath, chargePayload);
			assert.equal(chargeRes1.status, 200, `charge-once run 1 failed: ${chargeRes1.status} ${chargeRes1.text}`);
			assert.equal(chargeRes1.json?.paid, true);
			assert.equal(chargeRes1.json?.latchguard?.replayed, false);
			const chargeExec1 = await n8n.waitForNewExecution(chargeOnce.id, chargeBefore1, 30_000);
			assert.equal(chargeExec1.status, 'success', `charge-once exec 1 failed: ${getExecutionErrorText(chargeExec1)}`);

			const chargeBefore2 = new Set((await n8n.listExecutions(chargeOnce.id, 50)).map((e) => String(e.id)));
			const chargeRes2 = await n8n.triggerWebhook(chargeOnceAdapted.webhookPath, chargePayload);
			assert.equal(chargeRes2.status, 200, `charge-once run 2 failed: ${chargeRes2.status} ${chargeRes2.text}`);
			assert.equal(chargeRes2.json?.paid, true);
			assert.equal(chargeRes2.json?.latchguard?.replayed, true);
			const chargeExec2 = await n8n.waitForNewExecution(chargeOnce.id, chargeBefore2, 30_000);
			assert.equal(chargeExec2.status, 'success', `charge-once exec 2 failed: ${getExecutionErrorText(chargeExec2)}`);
			assert.equal(ledger.payCount(chargeOkKey), 1);

			const chargeBadKey = 'bad-ex-charge-1';
			const chargeBeforeBad = new Set((await n8n.listExecutions(chargeOnce.id, 50)).map((e) => String(e.id)));
			await n8n.triggerWebhook(chargeOnceAdapted.webhookPath, {
				order_id: chargeBadKey,
				amount: '49.00',
				customer_email: 'buyer@example.com',
			});
			const chargeBadExec = await n8n.waitForNewExecution(chargeOnce.id, chargeBeforeBad, 30_000);
			assert.equal(chargeBadExec.status, 'error', 'Expected failing charge-once execution to end in error');
			assert.equal(ledger.payCount(chargeBadKey), 1);

			// 4. Run refund-tool via Chat Trigger: success, duplicate replay, and failing action.
			const chatPath = `${refundToolAdapted.chatWebhookId}/chat`;
			const refundOkKey = 'ex-refund-ok-1';
			ledger.clearLlmToolResults();

			const refundExec1 = await runWebhookAndWait(n8n, refundTool, chatPath, {
				chatInput: JSON.stringify({ key: refundOkKey }),
				sessionId: 'ex-session-1',
			});
			assert.equal(refundExec1.status, 'success', `refund-tool run 1 failed: ${getExecutionErrorText(refundExec1)}`);

			const refundExec2 = await runWebhookAndWait(n8n, refundTool, chatPath, {
				chatInput: JSON.stringify({ key: refundOkKey }),
				sessionId: 'ex-session-2',
			});
			assert.equal(refundExec2.status, 'success', `refund-tool run 2 failed: ${getExecutionErrorText(refundExec2)}`);
			assert.equal(ledger.payCount(refundOkKey), 1);

			const okToolResults = ledger.getLlmToolResults();
			assert.equal(okToolResults.length, 2, `Expected 2 refund tool results, got ${okToolResults.length}`);
			assert.match(okToolResults[0].content, /"replayed"\s*:\s*false/);
			assert.match(okToolResults[1].content, /"replayed"\s*:\s*true/);

			const refundBadKey = 'bad-ex-refund-1';
			ledger.clearLlmToolResults();
			const refundBadExec = await runWebhookAndWait(n8n, refundTool, chatPath, {
				chatInput: JSON.stringify({ key: refundBadKey }),
				sessionId: 'ex-session-3',
			});
			assert.equal(
				refundBadExec.status,
				'success',
				`refund-tool error run should finish cleanly via On Error: Continue: ${getExecutionErrorText(refundBadExec)}`,
			);
			assert.equal(ledger.payCount(refundBadKey), 1);
			const badToolResults = ledger.getLlmToolResults();
			assert.equal(badToolResults.length, 1);
			assert.match(badToolResults[0].content, /sub-workflow failed/i);

			// 5. Sub-workflows must have ZERO saved executions (neither success nor error).
			const chargeOrderExecs = await n8n.listExecutions(chargeOrder.id, 50);
			const refundOrderExecs = await n8n.listExecutions(refundOrder.id, 50);
			assert.equal(
				chargeOrderExecs.length,
				0,
				`Expected 0 executions for charge-order sub-workflow, found ${chargeOrderExecs.length}`,
			);
			assert.equal(
				refundOrderExecs.length,
				0,
				`Expected 0 executions for refund-order sub-workflow, found ${refundOrderExecs.length}`,
			);

			return {
				pay: {
					[chargeOkKey]: ledger.payCount(chargeOkKey),
					[chargeBadKey]: ledger.payCount(chargeBadKey),
					[refundOkKey]: ledger.payCount(refundOkKey),
					[refundBadKey]: ledger.payCount(refundBadKey),
				},
				subWorkflowExecutions: {
					chargeOrder: chargeOrderExecs.length,
					refundOrder: refundOrderExecs.length,
				},
			};
		},
	},
];
