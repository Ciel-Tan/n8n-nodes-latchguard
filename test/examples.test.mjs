import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examplesDir = path.join(repoRoot, 'examples');

const EXAMPLE_FILES = [
	'charge-order.json',
	'charge-once.json',
	'refund-order.json',
	'refund-tool.json',
];

const SUB_WORKFLOW_FILES = ['charge-order.json', 'refund-order.json'];

function loadExample(filename) {
	const raw = readFileSync(path.join(examplesDir, filename), 'utf8');
	return { raw, data: JSON.parse(raw) };
}

function walkKeys(value, visit, trail = '') {
	if (Array.isArray(value)) {
		value.forEach((item, index) => walkKeys(item, visit, `${trail}[${index}]`));
		return;
	}
	if (value && typeof value === 'object') {
		for (const [key, child] of Object.entries(value)) {
			const nextPath = trail ? `${trail}.${key}` : key;
			visit(key, child, nextPath);
			walkKeys(child, visit, nextPath);
		}
	}
}

test('all four example workflows are valid JSON without credentials, pinData, or machine IDs', () => {
	const forbiddenText = [
		/\/Users\//,
		/\/home\//,
		/[A-Z]:\\/,
		/lg_(live|test|e2e)_/i,
		/sk-[a-zA-Z0-9_-]{8,}/,
		/[a-zA-Z0-9._%+-]+@(?!example\.com\b)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
	];

	for (const filename of EXAMPLE_FILES) {
		const { raw, data } = loadExample(filename);

		assert.equal(typeof data.name, 'string', `${filename}: missing workflow name`);
		assert.ok(data.name.trim().length > 0, `${filename}: empty workflow name`);
		assert.ok(Array.isArray(data.nodes) && data.nodes.length >= 2, `${filename}: expected nodes array`);
		assert.ok(
			data.connections && typeof data.connections === 'object' && !Array.isArray(data.connections),
			`${filename}: expected connections object`,
		);

		assert.equal(Object.hasOwn(data, 'id'), false, `${filename}: must not include workflow id`);
		assert.equal(Object.hasOwn(data, 'versionId'), false, `${filename}: must not include versionId`);
		assert.equal(Object.hasOwn(data, 'instanceId'), false, `${filename}: must not include instanceId`);
		assert.equal(Object.hasOwn(data, 'pinData'), false, `${filename}: must not include pinData`);

		walkKeys(data, (key, _val, keyPath) => {
			assert.notEqual(key, 'credentials', `${filename}: must not contain credentials at ${keyPath}`);
			assert.notEqual(key, 'pinData', `${filename}: must not contain pinData at ${keyPath}`);
			assert.notEqual(key, 'instanceId', `${filename}: must not contain instanceId at ${keyPath}`);
			assert.notEqual(key, 'versionId', `${filename}: must not contain versionId at ${keyPath}`);
		});

		for (const pattern of forbiddenText) {
			assert.doesNotMatch(raw, pattern, `${filename}: matched forbidden pattern ${pattern}`);
		}
	}
});

test('sub-workflow examples disable execution saving and configure idempotent HTTP Request without retryOnFail', () => {
	const expectedUrls = {
		'charge-order.json': 'https://example.com/charges',
		'refund-order.json': 'https://example.com/refunds',
	};

	for (const filename of SUB_WORKFLOW_FILES) {
		const { data } = loadExample(filename);

		assert.equal(
			data.settings?.saveDataErrorExecution,
			'none',
			`${filename}: saveDataErrorExecution must be "none"`,
		);
		assert.equal(
			data.settings?.saveDataSuccessExecution,
			'none',
			`${filename}: saveDataSuccessExecution must be "none"`,
		);
		assert.equal(
			data.settings?.saveManualExecutions,
			false,
			`${filename}: saveManualExecutions must be false`,
		);

		const trigger = data.nodes.find((n) => n.type === 'n8n-nodes-base.executeWorkflowTrigger');
		assert.ok(trigger, `${filename}: missing Execute Workflow Trigger node`);

		const httpNode = data.nodes.find((n) => n.type === 'n8n-nodes-base.httpRequest');
		assert.ok(httpNode, `${filename}: missing HTTP Request node`);
		assert.equal(httpNode.retryOnFail, false, `${filename}: HTTP Request retryOnFail must be false`);
		assert.equal(httpNode.parameters?.method, 'POST', `${filename}: HTTP Request method must be POST`);
		assert.equal(httpNode.parameters?.url, expectedUrls[filename], `${filename}: unexpected URL`);
		assert.equal(httpNode.parameters?.sendHeaders, true, `${filename}: sendHeaders must be true`);

		const headers = httpNode.parameters?.headerParameters?.parameters ?? [];
		const idemHeader = headers.find((h) => String(h.name).toLowerCase() === 'idempotency-key');
		assert.ok(idemHeader, `${filename}: missing Idempotency-Key header`);
		assert.match(
			String(idemHeader.value),
			/^=(charge|refund)_order:\{\{ \$json\.latchguard\.key \}\}$/,
			`${filename}: a charge and a refund of one order need different Idempotency-Keys`,
		);

		assert.match(
			String(httpNode.parameters?.jsonBody ?? ''),
			/\$json\.latchguard\.key/,
			`${filename}: request body must reference $json.latchguard.key`,
		);

		const triggerLinks = data.connections?.[trigger.name]?.main?.[0] ?? [];
		assert.ok(
			triggerLinks.some((edge) => edge.node === httpNode.name),
			`${filename}: trigger must connect to HTTP Request node`,
		);
	}
});

test('charge-once.json wires Webhook -> LatchGuard (runOnce) -> Respond to Webhook', () => {
	const { data } = loadExample('charge-once.json');

	const webhook = data.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
	const lg = data.nodes.find((n) => n.type === 'n8n-nodes-latchguard.latchGuard');
	const respond = data.nodes.find((n) => n.type === 'n8n-nodes-base.respondToWebhook');

	assert.ok(webhook, 'charge-once.json: missing Webhook node');
	assert.ok(lg, 'charge-once.json: missing n8n-nodes-latchguard.latchGuard node');
	assert.ok(respond, 'charge-once.json: missing Respond to Webhook node');

	assert.equal(lg.parameters?.operation, 'runOnce');
	assert.equal(lg.retryOnFail, false, 'charge-once.json: LatchGuard retryOnFail must be false');
	assert.ok(
		typeof lg.parameters?.action === 'string' && lg.parameters.action.length > 0,
		'charge-once.json: LatchGuard action must be non-empty',
	);
	assert.ok(
		typeof lg.parameters?.key === 'string' && lg.parameters.key.length > 0,
		'charge-once.json: LatchGuard key must be non-empty',
	);

	assert.ok(
		(data.connections?.[webhook.name]?.main?.[0] ?? []).some((e) => e.node === lg.name),
		'charge-once.json: Webhook must connect to LatchGuard',
	);
	assert.ok(
		(data.connections?.[lg.name]?.main?.[0] ?? []).some((e) => e.node === respond.name),
		'charge-once.json: LatchGuard must connect to Respond to Webhook',
	);
});

test('refund-tool.json wires Chat Trigger -> AI Agent with OpenAI model and LatchGuard tool (On Error: Continue)', () => {
	const { data } = loadExample('refund-tool.json');

	const chatTrigger = data.nodes.find((n) => n.type === '@n8n/n8n-nodes-langchain.chatTrigger');
	const agent = data.nodes.find((n) => n.type === '@n8n/n8n-nodes-langchain.agent');
	const model = data.nodes.find((n) => n.type === '@n8n/n8n-nodes-langchain.lmChatOpenAi');
	const lgTool = data.nodes.find((n) => n.type === 'n8n-nodes-latchguard.latchGuardTool');

	assert.ok(chatTrigger, 'refund-tool.json: missing Chat Trigger node');
	assert.ok(agent, 'refund-tool.json: missing AI Agent node');
	assert.ok(model, 'refund-tool.json: missing OpenAI Chat Model node');
	assert.ok(lgTool, 'refund-tool.json: missing n8n-nodes-latchguard.latchGuardTool node');

	assert.equal(lgTool.parameters?.operation, 'runOnce');
	assert.equal(
		lgTool.onError,
		'continueRegularOutput',
		'refund-tool.json: LatchGuard tool must set onError to continueRegularOutput',
	);
	assert.equal(lgTool.retryOnFail, false, 'refund-tool.json: LatchGuard tool retryOnFail must be false');
	assert.match(
		String(lgTool.parameters?.key ?? ''),
		/\$fromAI\(/,
		'refund-tool.json: LatchGuard tool key should use $fromAI(...)',
	);
	assert.doesNotMatch(
		JSON.stringify(lgTool.parameters?.details ?? {}),
		/\$fromAI/,
		'refund-tool.json: Details that a model words anew each time would block the same refund',
	);

	assert.ok(
		(data.connections?.[chatTrigger.name]?.main?.[0] ?? []).some((e) => e.node === agent.name),
		'refund-tool.json: Chat Trigger must connect to AI Agent',
	);
	assert.ok(
		(data.connections?.[model.name]?.ai_languageModel?.[0] ?? []).some((e) => e.node === agent.name),
		'refund-tool.json: OpenAI Chat Model must connect via ai_languageModel to AI Agent',
	);
	assert.ok(
		(data.connections?.[lgTool.name]?.ai_tool?.[0] ?? []).some((e) => e.node === agent.name),
		'refund-tool.json: LatchGuard tool must connect via ai_tool to AI Agent',
	);
});
