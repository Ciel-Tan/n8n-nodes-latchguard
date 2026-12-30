import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';

const DEFAULT_API_KEY = 'lg_e2e_fake_key_9f8a7b6c5d4e';
const DEFAULT_LEASE_MS = 15 * 60_000;
const APPROVAL_TIMEOUT_MS = 60 * 60_000;
const KEY_TTL_MS = 24 * 60 * 60_000;
const LOOP_THRESHOLD = 3;
const MAX_STORED_RESULT_BYTES = 65_536;
const DEFAULT_SLOW_MS = 6_000;

const HTTP_STATUS = {
	ERR_UNAUTHORIZED: 401,
	ERR_VALIDATION: 400,
	ERR_NOT_FOUND: 404,
	ERR_REQUEST_IN_FLIGHT: 409,
	ERR_IDEMPOTENCY_CONFLICT: 409,
	ERR_OUTCOME_UNKNOWN: 409,
	ERR_LOOP_DETECTED: 409,
	ERR_ACTION_REJECTED: 403,
	ERR_RUN_STOPPED: 403,
	ERR_BUDGET_EXCEEDED: 403,
	ERR_RATE_LIMITED: 429,
};

function canonicalize(value) {
	if (value !== null && typeof value === 'object') {
		if (typeof value.toJSON === 'function') {
			return canonicalize(value.toJSON());
		}
		if (Array.isArray(value)) {
			return value.map(canonicalize);
		}
		const sorted = {};
		for (const key of Object.keys(value).sort()) {
			if (value[key] !== undefined) {
				sorted[key] = canonicalize(value[key]);
			}
		}
		return sorted;
	}
	return value;
}

function sha256Hex(text) {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readRequestBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

function sendJson(res, status, payload) {
	const text = JSON.stringify(payload);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(text, 'utf8'),
	});
	res.end(text);
}

function sendError(res, code, message, extra = {}) {
	const status = HTTP_STATUS[code] ?? 400;
	sendJson(res, status, { error: { code, message }, ...extra });
}

function sendSseChunks(res, chunks) {
	res.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache',
		Connection: 'keep-alive',
	});
	for (const chunk of chunks) {
		res.write(`data: ${JSON.stringify(chunk)}\n\n`);
	}
	res.write('data: [DONE]\n\n');
	res.end();
}

function extractKeyFromRequest(url, body) {
	const queryKey = url.searchParams.get('key');
	if (queryKey && queryKey.trim().length > 0) {
		return queryKey.trim();
	}
	if (body && typeof body === 'object') {
		if (typeof body.key === 'string' && body.key.trim().length > 0) {
			return body.key.trim();
		}
		if (
			body.latchguard &&
			typeof body.latchguard === 'object' &&
			typeof body.latchguard.key === 'string' &&
			body.latchguard.key.trim().length > 0
		) {
			return body.latchguard.key.trim();
		}
		if (typeof body.order_id === 'string' && body.order_id.trim().length > 0) {
			return body.order_id.trim();
		}
	}
	return 'unknown';
}

function extractUserKey(messages) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role !== 'user') continue;
		const text =
			typeof msg.content === 'string'
				? msg.content
				: Array.isArray(msg.content)
					? msg.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join(' ')
					: '';
		try {
			const parsed = JSON.parse(text);
			if (parsed && typeof parsed.key === 'string') {
				return parsed.key;
			}
		} catch {
			// Plain text prompt
		}
		const match = text.match(/key\s*[:=]\s*([^\s,}"']+)/i);
		if (match) {
			return match[1];
		}
		if (text.trim().length > 0) {
			return text.trim();
		}
	}
	return 'ai-default-key';
}

function buildToolArguments(toolDef, key) {
	const props = toolDef?.function?.parameters?.properties;
	if (!props || typeof props !== 'object') {
		return { key };
	}
	const args = {};
	const names = Object.keys(props);
	if (names.length === 0) {
		return { key };
	}
	for (const name of names) {
		const schema = props[name];
		const type = schema?.type;
		if (type === 'number' || type === 'integer') {
			args[name] = 1;
		} else if (type === 'boolean') {
			args[name] = false;
		} else {
			// A model words free text differently each time; only the key is the same.
			args[name] = name === 'key' ? key : `${name} ${randomBytes(4).toString('hex')}`;
		}
	}
	return args;
}

export async function startLedger(options = {}) {
	const apiKey = options.apiKey ?? DEFAULT_API_KEY;
	const slowMs = options.slowMs ?? DEFAULT_SLOW_MS;

	const runs = new Map();
	const invocations = new Map();
	const attemptsByScopedKey = new Map();
	const attemptsByActionId = new Map();
	const payCounts = new Map();
	const laterCounts = new Map();
	const failOnceSeen = new Set();
	const payStartWaiters = new Map();
	const llmToolResults = [];
	const reserveLog = [];
	const activeTimers = new Set();

	let silenced = false;
	let droppedReportsLeft = 0;

	function resetAll() {
		runs.clear();
		invocations.clear();
		attemptsByScopedKey.clear();
		attemptsByActionId.clear();
		payCounts.clear();
		laterCounts.clear();
		failOnceSeen.clear();
		payStartWaiters.clear();
		llmToolResults.length = 0;
		reserveLog.length = 0;
		silenced = false;
		droppedReportsLeft = 0;
	}

	function latestAttempt(scopedKey) {
		const list = attemptsByScopedKey.get(scopedKey);
		if (!list || list.length === 0) return undefined;
		return list[list.length - 1];
	}

	function isLatestAttempt(attempt) {
		const latest = latestAttempt(attempt.scopedKey);
		return latest?.actionId === attempt.actionId;
	}

	function countInvocations(runId, fingerprint, round) {
		let count = 0;
		for (const inv of invocations.values()) {
			if (inv.runId === runId && inv.fingerprint === fingerprint && inv.round === round) {
				count += 1;
			}
		}
		return count;
	}

	function getLastDecision(runId, fingerprint, callId, scopedKey) {
		const invKey = `${runId}\0${fingerprint}\0${callId}\0${scopedKey}`;
		const inv = invocations.get(invKey);
		if (!inv || inv.lastDecision === 'ERR_LOOP_DETECTED') {
			return null;
		}
		return inv.lastDecision;
	}

	function recordInvocation(runId, fingerprint, callId, scopedKey, round, decision) {
		const invKey = `${runId}\0${fingerprint}\0${callId}\0${scopedKey}`;
		invocations.set(invKey, {
			runId,
			fingerprint,
			callId,
			scopedKey,
			round,
			lastDecision: decision,
		});
	}

	function hasFailedAttempt(scopedKey, runId, callId, now) {
		const list = attemptsByScopedKey.get(scopedKey) ?? [];
		return list.some(
			(attempt) =>
				attempt.status === 'FAILED_RETRYABLE' &&
				attempt.runId === runId &&
				attempt.callId === callId &&
				attempt.keyExpiresAt > now,
		);
	}

	function handleReserve(body) {
		const now = Date.now();
		if (
			!body ||
			typeof body !== 'object' ||
			typeof body.runId !== 'string' ||
			typeof body.callId !== 'string' ||
			typeof body.action !== 'string' ||
			typeof body.idempotencyKey !== 'string' ||
			!Number.isInteger(body.leaseMs)
		) {
			return { status: 400, payload: { error: { code: 'ERR_VALIDATION', message: 'Invalid reserve body' } } };
		}

		const { runId, callId, action, idempotencyKey: rawKey } = body;
		const argsText = JSON.stringify(canonicalize(body.args ?? null));
		const argsSha256 = sha256Hex(argsText);
		const scopedKey = sha256Hex(`${action}\0${rawKey}`);
		const leaseMs =
			typeof body.leaseMs === 'number' && Number.isFinite(body.leaseMs) && body.leaseMs > 0
				? body.leaseMs
				: DEFAULT_LEASE_MS;
		const maxSteps =
			typeof body.run?.maxSteps === 'number' && Number.isFinite(body.run.maxSteps) && body.run.maxSteps > 0
				? Math.floor(body.run.maxSteps)
				: 25;
		const needsApproval = body.approval === true;

		let held = latestAttempt(scopedKey);

		// Rule 1: transport retry by same caller holding a live IN_FLIGHT lease.
		if (
			held &&
			held.status === 'IN_FLIGHT' &&
			held.leaseExpiresAt > now &&
			held.callId === callId &&
			held.runId === runId &&
			held.argsSha256 === argsSha256
		) {
			held.leaseExpiresAt = Math.max(held.leaseExpiresAt, now + leaseMs);
			held.keyExpiresAt = held.leaseExpiresAt + held.keyTtlMs;
			reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision: 'PROCEED' });
			return {
				status: 200,
				payload: {
					decision: 'PROCEED',
					actionId: held.actionId,
					leaseExpiresAt: held.leaseExpiresAt,
					riskyActions: [],
				},
			};
		}

		// Rule 2: stopped run stays stopped.
		let run = runs.get(runId);
		if (run && run.status !== 'ACTIVE') {
			const code =
				run.status === 'TRIPPED_LOOP'
					? 'ERR_LOOP_DETECTED'
					: run.status === 'TRIPPED_BUDGET'
						? 'ERR_BUDGET_EXCEEDED'
						: 'ERR_RUN_STOPPED';
			reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision: code });
			return {
				status: HTTP_STATUS[code],
				payload: { error: { code, message: `Run status is ${run.status}` }, riskyActions: [] },
			};
		}

		// Rule 3b: already awaiting undecided approval with same args.
		if (
			held &&
			held.status === 'AWAITING_HITL' &&
			held.leaseExpiresAt > now &&
			held.approvalDecidedAt === null &&
			held.argsSha256 === argsSha256
		) {
			reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision: 'AWAITING_HITL' });
			return {
				status: 200,
				payload: {
					decision: 'AWAITING_HITL',
					actionId: held.actionId,
					expiresInMs: Math.max(0, held.leaseExpiresAt - now),
					riskyActions: [],
				},
			};
		}

		// Initialize run if first seen (first call fixes maxSteps).
		if (!run) {
			run = { status: 'ACTIVE', maxSteps, stepCount: 0, round: 0 };
			runs.set(runId, run);
		}

		// Rule 4: loop threshold & maxSteps.
		const fingerprint = `${action}|${argsSha256}`;
		const priorDecision = getLastDecision(runId, fingerprint, callId, scopedKey);
		if (priorDecision === null) {
			const sameCalls = countInvocations(runId, fingerprint, run.round) + 1;
			run.stepCount += 1;
			if (sameCalls >= LOOP_THRESHOLD || run.stepCount > run.maxSteps) {
				run.status = 'TRIPPED_LOOP';
				recordInvocation(runId, fingerprint, callId, scopedKey, run.round, 'ERR_LOOP_DETECTED');
				reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision: 'ERR_LOOP_DETECTED' });
				return {
					status: HTTP_STATUS.ERR_LOOP_DETECTED,
					payload: {
						error: {
							code: 'ERR_LOOP_DETECTED',
							message:
								sameCalls >= LOOP_THRESHOLD
									? 'The run repeated the same action too many times'
									: 'The run exceeded its step limit',
						},
						riskyActions: [],
					},
				};
			}
		}

		// Expire leases / approvals before Rule 5.
		if (held && held.status === 'IN_FLIGHT' && held.leaseExpiresAt <= now) {
			held.status = 'OUTCOME_UNKNOWN';
		}
		if (held && held.status === 'AWAITING_HITL' && held.leaseExpiresAt <= now) {
			held.status = 'EXPIRED_DENIED';
		}

		const finishRefusal = (code, message) => {
			recordInvocation(runId, fingerprint, callId, scopedKey, run.round, code);
			reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision: code });
			return {
				status: HTTP_STATUS[code] ?? 409,
				payload: { error: { code, message }, riskyActions: [] },
			};
		};

		if (held && held.keyExpiresAt > now) {
			// Rule 5: args mismatch.
			if (held.argsSha256 !== argsSha256) {
				return finishRefusal(
					'ERR_IDEMPOTENCY_CONFLICT',
					'This idempotency key was used with other arguments',
				);
			}
			// Rule 6: committed -> replay.
			if (held.status === 'COMMITTED') {
				recordInvocation(runId, fingerprint, callId, scopedKey, run.round, 'REPLAY');
				reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision: 'REPLAY' });
				return {
					status: 200,
					payload: {
						decision: 'REPLAY',
						actionId: held.actionId,
						resultStored: held.resultStored,
						result: held.resultStored ? held.result : null,
						riskyActions: [],
					},
				};
			}
			// Rule 7: in flight.
			if (held.status === 'IN_FLIGHT') {
				return finishRefusal('ERR_REQUEST_IN_FLIGHT', 'This action is already in progress');
			}
			// Rule 7b: decided approval -> claim to IN_FLIGHT.
			if (held.status === 'AWAITING_HITL') {
				if (held.approvalDecidedAt === null) {
					return finishRefusal('ERR_REQUEST_IN_FLIGHT', 'This action is waiting for approval');
				}
				held.status = 'IN_FLIGHT';
				held.runId = runId;
				held.callId = callId;
				held.leaseExpiresAt = now + leaseMs;
				held.keyExpiresAt = held.leaseExpiresAt + held.keyTtlMs;
				recordInvocation(runId, fingerprint, callId, scopedKey, run.round, 'PROCEED');
				reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision: 'PROCEED' });
				return {
					status: 200,
					payload: {
						decision: 'PROCEED',
						actionId: held.actionId,
						leaseExpiresAt: held.leaseExpiresAt,
						riskyActions: [],
					},
				};
			}
			// Rule 8: unknown outcome.
			if (held.status === 'OUTCOME_UNKNOWN') {
				return finishRefusal('ERR_OUTCOME_UNKNOWN', 'The outcome of an earlier attempt is unknown');
			}
			// Rule 9: rejected or expired.
			if (held.status === 'REJECTED' || held.status === 'EXPIRED_DENIED') {
				return finishRefusal('ERR_ACTION_REJECTED', 'This action was not approved');
			}
		}

		// Rule 10: a call that already failed not_performed cannot open another attempt.
		if (held && hasFailedAttempt(scopedKey, runId, callId, now)) {
			return finishRefusal(
				'ERR_IDEMPOTENCY_CONFLICT',
				'This call already failed; retry with a new call',
			);
		}

		// Rule 13: open a new attempt.
		const attemptNo = (held?.attemptNo ?? 0) + 1;
		const actionId = `${scopedKey.slice(0, 16)}:${attemptNo}`;
		const leaseExpiresAt = now + (needsApproval ? APPROVAL_TIMEOUT_MS : leaseMs);
		const keyExpiresAt = leaseExpiresAt + KEY_TTL_MS;
		const attempt = {
			actionId,
			scopedKey,
			rawKey,
			action,
			attemptNo,
			runId,
			callId,
			argsSha256,
			status: needsApproval ? 'AWAITING_HITL' : 'IN_FLIGHT',
			approvalDecidedAt: null,
			leaseExpiresAt,
			keyExpiresAt,
			keyTtlMs: KEY_TTL_MS,
			resultStored: false,
			result: null,
		};

		const list = attemptsByScopedKey.get(scopedKey) ?? [];
		list.push(attempt);
		attemptsByScopedKey.set(scopedKey, list);
		attemptsByActionId.set(actionId, attempt);

		const decision = needsApproval ? 'AWAITING_HITL' : 'PROCEED';
		recordInvocation(runId, fingerprint, callId, scopedKey, run.round, decision);
		reserveLog.push({ action, idempotencyKey: rawKey, runId, callId, decision });

		if (needsApproval) {
			return {
				status: 200,
				payload: {
					decision: 'AWAITING_HITL',
					actionId,
					expiresInMs: Math.max(0, leaseExpiresAt - now),
					riskyActions: [],
				},
			};
		}
		return {
			status: 200,
			payload: {
				decision: 'PROCEED',
				actionId,
				leaseExpiresAt,
				riskyActions: [],
			},
		};
	}

	function handleDecision(actionId) {
		const now = Date.now();
		const attempt = attemptsByActionId.get(actionId);
		if (!attempt) {
			return { status: 404, payload: { error: { code: 'ERR_NOT_FOUND', message: 'No action has this id' } } };
		}
		if (attempt.status === 'AWAITING_HITL') {
			if (attempt.leaseExpiresAt <= now) {
				attempt.status = 'EXPIRED_DENIED';
				return { status: 200, payload: { state: 'expired', expiresInMs: 0 } };
			}
			if (attempt.approvalDecidedAt !== null) {
				return {
					status: 200,
					payload: { state: 'approved', expiresInMs: Math.max(0, attempt.leaseExpiresAt - now) },
				};
			}
			return {
				status: 200,
				payload: { state: 'pending', expiresInMs: Math.max(0, attempt.leaseExpiresAt - now) },
			};
		}
		if (attempt.status === 'IN_FLIGHT' || attempt.status === 'COMMITTED') {
			return { status: 200, payload: { state: 'approved', expiresInMs: 0 } };
		}
		if (attempt.status === 'REJECTED') {
			return { status: 200, payload: { state: 'rejected', expiresInMs: 0 } };
		}
		return { status: 200, payload: { state: 'expired', expiresInMs: 0 } };
	}

	function handleCommit(actionId, body) {
		const now = Date.now();
		const attempt = attemptsByActionId.get(actionId);
		if (!attempt) {
			return { status: 404, payload: { error: { code: 'ERR_NOT_FOUND', message: 'No action has this id' } } };
		}
		if (attempt.status === 'COMMITTED') {
			return { status: 200, payload: { ok: true } };
		}
		if (attempt.status !== 'IN_FLIGHT' && !(attempt.status === 'OUTCOME_UNKNOWN' && isLatestAttempt(attempt))) {
			return {
				status: 409,
				payload: {
					error: { code: 'ERR_IDEMPOTENCY_CONFLICT', message: 'This action cannot change to that outcome' },
				},
			};
		}

		let resultStored = false;
		let storedResult = null;
		if (body && typeof body === 'object' && Object.hasOwn(body, 'result')) {
			const encoded = JSON.stringify(body.result);
			if (typeof encoded === 'string' && Buffer.byteLength(encoded, 'utf8') <= MAX_STORED_RESULT_BYTES) {
				resultStored = true;
				storedResult = body.result;
			}
		}

		attempt.status = 'COMMITTED';
		attempt.resultStored = resultStored;
		attempt.result = storedResult;
		attempt.keyExpiresAt = now + attempt.keyTtlMs;
		return { status: 200, payload: { ok: true } };
	}

	function handleFail(actionId, body) {
		const attempt = attemptsByActionId.get(actionId);
		if (!attempt) {
			return { status: 404, payload: { error: { code: 'ERR_NOT_FOUND', message: 'No action has this id' } } };
		}
		const targetStatus = body?.outcome === 'not_performed' ? 'FAILED_RETRYABLE' : 'OUTCOME_UNKNOWN';
		if (attempt.status === targetStatus) {
			return { status: 200, payload: { ok: true } };
		}
		if (attempt.status !== 'IN_FLIGHT' && !(attempt.status === 'OUTCOME_UNKNOWN' && isLatestAttempt(attempt))) {
			return {
				status: 409,
				payload: {
					error: { code: 'ERR_IDEMPOTENCY_CONFLICT', message: 'This action cannot change to that outcome' },
				},
			};
		}
		attempt.status = targetStatus;
		attempt.resultStored = false;
		attempt.result = null;
		return { status: 200, payload: { ok: true } };
	}

	function handleChatCompletions(body, res) {
		const messages = Array.isArray(body?.messages) ? body.messages : [];
		const tools = Array.isArray(body?.tools) ? body.tools : [];
		const model = typeof body?.model === 'string' ? body.model : 'gpt-4o-mini';
		const stream = body?.stream === true;
		const id = `chatcmpl-e2e-${Date.now()}`;
		const created = Math.floor(Date.now() / 1000);

		const toolMessages = messages.filter((msg) => msg?.role === 'tool');
		if (toolMessages.length === 0 && tools.length > 0) {
			const toolDef = tools[0];
			const toolName = toolDef?.function?.name ?? 'LatchGuard';
			const key = extractUserKey(messages);
			const toolArgs = JSON.stringify(buildToolArguments(toolDef, key));
			const toolCallId = `call_e2e_${Date.now()}`;

			if (stream) {
				sendSseChunks(res, [
					{
						id,
						object: 'chat.completion.chunk',
						created,
						model,
						choices: [
							{
								index: 0,
								delta: {
									role: 'assistant',
									content: null,
									tool_calls: [
										{
											index: 0,
											id: toolCallId,
											type: 'function',
											function: { name: toolName, arguments: '' },
										},
									],
								},
								finish_reason: null,
							},
						],
					},
					{
						id,
						object: 'chat.completion.chunk',
						created,
						model,
						choices: [
							{
								index: 0,
								delta: {
									tool_calls: [
										{
											index: 0,
											function: { arguments: toolArgs },
										},
									],
								},
								finish_reason: null,
							},
						],
					},
					{
						id,
						object: 'chat.completion.chunk',
						created,
						model,
						choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
					},
				]);
				return;
			}

			sendJson(res, 200, {
				id,
				object: 'chat.completion',
				created,
				model,
				choices: [
					{
						index: 0,
						message: {
							role: 'assistant',
							content: null,
							tool_calls: [
								{
									id: toolCallId,
									type: 'function',
									function: { name: toolName, arguments: toolArgs },
								},
							],
						},
						finish_reason: 'tool_calls',
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
			});
			return;
		}

		const lastTool = toolMessages[toolMessages.length - 1];
		const toolContent =
			typeof lastTool?.content === 'string'
				? lastTool.content
				: Array.isArray(lastTool?.content)
					? lastTool.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
					: lastTool?.content == null
						? ''
						: JSON.stringify(lastTool.content);
		llmToolResults.push({
			toolCallId: lastTool?.tool_call_id ?? null,
			content: toolContent,
		});

		const finalText = `Observed tool result: ${toolContent}`;
		if (stream) {
			sendSseChunks(res, [
				{
					id,
					object: 'chat.completion.chunk',
					created,
					model,
					choices: [{ index: 0, delta: { role: 'assistant', content: finalText }, finish_reason: null }],
				},
				{
					id,
					object: 'chat.completion.chunk',
					created,
					model,
					choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
				},
			]);
			return;
		}

		sendJson(res, 200, {
			id,
			object: 'chat.completion',
			created,
			model,
			choices: [
				{
					index: 0,
					message: { role: 'assistant', content: finalText },
					finish_reason: 'stop',
				},
			],
			usage: { prompt_tokens: 15, completion_tokens: 15, total_tokens: 30 },
		});
	}

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? '/', 'http://localhost');
			const pathname = url.pathname;
			const method = (req.method ?? 'GET').toUpperCase();

			const rawBody = method === 'POST' || method === 'PUT' || method === 'PATCH' ? await readRequestBody(req) : '';
			let parsedBody = null;
			if (rawBody.trim().length > 0) {
				try {
					parsedBody = JSON.parse(rawBody);
				} catch {
					parsedBody = null;
				}
			}

			// Fake OpenAI endpoints for AI Agent scenarios.
			if (pathname === '/v1/models' && method === 'GET') {
				sendJson(res, 200, {
					object: 'list',
					data: [{ id: 'gpt-4o-mini', object: 'model', created: 0, owned_by: 'e2e' }],
				});
				return;
			}
			if (pathname === '/v1/chat/completions' && method === 'POST') {
				handleChatCompletions(parsedBody, res);
				return;
			}

			// Fake payment & downstream endpoints.
			if (pathname === '/pay') {
				const key = extractKeyFromRequest(url, parsedBody);
				const count = (payCounts.get(key) ?? 0) + 1;
				payCounts.set(key, count);

				const waiters = payStartWaiters.get(key);
				if (waiters && waiters.length > 0) {
					payStartWaiters.delete(key);
					for (const resolve of waiters) resolve(count);
				}

				if (key.startsWith('bad')) {
					sendJson(res, 500, { error: 'Payment declined', key, count });
					return;
				}
				if (key.startsWith('slow')) {
					const timer = setTimeout(() => {
						activeTimers.delete(timer);
						if (!res.destroyed && !res.writableEnded) {
							sendJson(res, 200, { paid: true, key, chargeId: `ch_${key}_${count}`, count });
						}
					}, slowMs);
					timer.unref();
					activeTimers.add(timer);
					return;
				}
				sendJson(res, 200, { paid: true, key, chargeId: `ch_${key}_${count}`, count });
				return;
			}

			if (pathname === '/later') {
				const key = extractKeyFromRequest(url, parsedBody);
				const count = (laterCounts.get(key) ?? 0) + 1;
				laterCounts.set(key, count);
				sendJson(res, 200, { later: true, key, count });
				return;
			}

			if (pathname === '/fail-once') {
				const key = extractKeyFromRequest(url, parsedBody);
				if (!failOnceSeen.has(key)) {
					failOnceSeen.add(key);
					sendJson(res, 500, { error: 'Downstream step failed once', key });
					return;
				}
				sendJson(res, 200, { downstreamOk: true, key });
				return;
			}

			// Ledger API endpoints (/v1/actions/*).
			if (pathname.startsWith('/v1/actions/')) {
				if (silenced) {
					sendJson(res, 503, { error: { code: 'ERR_INTERNAL', message: 'Ledger silenced' } });
					return;
				}
				if (req.headers.authorization !== `Bearer ${apiKey}`) {
					sendError(res, 'ERR_UNAUTHORIZED', 'Invalid API key');
					return;
				}

				if (pathname === '/v1/actions/risky' && method === 'GET') {
					sendJson(res, 200, { riskyActions: [] });
					return;
				}

				if (pathname === '/v1/actions/reserve' && method === 'POST') {
					const out = handleReserve(parsedBody);
					sendJson(res, out.status, out.payload);
					return;
				}

				const decisionMatch = pathname.match(/^\/v1\/actions\/([^/]+)\/decision$/);
				if (decisionMatch && method === 'GET') {
					const actionId = decodeURIComponent(decisionMatch[1]);
					const out = handleDecision(actionId);
					sendJson(res, out.status, out.payload);
					return;
				}

				const commitMatch = pathname.match(/^\/v1\/actions\/([^/]+)\/commit$/);
				if (commitMatch && method === 'POST') {
					if (droppedReportsLeft > 0) {
						droppedReportsLeft -= 1;
						sendJson(res, 503, { error: { code: 'ERR_INTERNAL', message: 'Report dropped' } });
						return;
					}
					const actionId = decodeURIComponent(commitMatch[1]);
					const out = handleCommit(actionId, parsedBody);
					sendJson(res, out.status, out.payload);
					return;
				}

				const failMatch = pathname.match(/^\/v1\/actions\/([^/]+)\/fail$/);
				if (failMatch && method === 'POST') {
					if (droppedReportsLeft > 0) {
						droppedReportsLeft -= 1;
						sendJson(res, 503, { error: { code: 'ERR_INTERNAL', message: 'Report dropped' } });
						return;
					}
					const actionId = decodeURIComponent(failMatch[1]);
					const out = handleFail(actionId, parsedBody);
					sendJson(res, out.status, out.payload);
					return;
				}
			}

			sendJson(res, 404, { error: { code: 'ERR_NOT_FOUND', message: `Unknown route ${method} ${pathname}` } });
		} catch (error) {
			if (!res.headersSent) {
				sendJson(res, 500, { error: { code: 'ERR_INTERNAL', message: String(error?.message ?? error) } });
			}
		}
	});

	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '0.0.0.0', () => {
			server.off('error', reject);
			resolve();
		});
	});

	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;

	function findPendingApproval(key) {
		let matched;
		for (const attempt of attemptsByActionId.values()) {
			if (
				attempt.rawKey === key &&
				attempt.status === 'AWAITING_HITL' &&
				attempt.approvalDecidedAt === null
			) {
				if (!matched || attempt.attemptNo > matched.attemptNo) {
					matched = attempt;
				}
			}
		}
		return matched;
	}

	return {
		port,
		apiKey,
		localUrl: `http://127.0.0.1:${port}`,
		dockerUrl: `http://host.docker.internal:${port}`,

		approve(key) {
			const attempt = findPendingApproval(key);
			if (!attempt) return false;
			const now = Date.now();
			attempt.approvalDecidedAt = now;
			attempt.leaseExpiresAt = now + APPROVAL_TIMEOUT_MS;
			return true;
		},

		reject(key) {
			const attempt = findPendingApproval(key);
			if (!attempt) return false;
			const now = Date.now();
			attempt.status = 'REJECTED';
			attempt.approvalDecidedAt = now;
			return true;
		},

		awaitingKeys() {
			const keys = [];
			for (const attempt of attemptsByActionId.values()) {
				if (attempt.status === 'AWAITING_HITL' && attempt.approvalDecidedAt === null) {
					keys.push(attempt.rawKey);
				}
			}
			return keys;
		},

		expireLeases() {
			const expired = Date.now() - 1;
			for (const attempt of attemptsByActionId.values()) {
				if (attempt.status === 'IN_FLIGHT') {
					attempt.leaseExpiresAt = expired;
					attempt.status = 'OUTCOME_UNKNOWN';
				}
			}
		},

		dropReports(n) {
			droppedReportsLeft = Math.max(0, Math.floor(Number(n) || 0));
		},

		silence(on) {
			silenced = Boolean(on);
		},

		payCount(key) {
			return payCounts.get(key) ?? 0;
		},

		laterCount(key) {
			return laterCounts.get(key) ?? 0;
		},

		totalLaterCount() {
			let total = 0;
			for (const count of laterCounts.values()) total += count;
			return total;
		},

		waitForPayStart(key, timeoutMs = 15_000) {
			if ((payCounts.get(key) ?? 0) > 0) {
				return Promise.resolve(payCounts.get(key));
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					activeTimers.delete(timer);
					const list = payStartWaiters.get(key);
					if (list) {
						const idx = list.indexOf(onStart);
						if (idx !== -1) list.splice(idx, 1);
					}
					reject(new Error(`Timed out waiting for /pay to start for key "${key}"`));
				}, timeoutMs);
				timer.unref();
				activeTimers.add(timer);

				const onStart = (count) => {
					clearTimeout(timer);
					activeTimers.delete(timer);
					resolve(count);
				};
				const list = payStartWaiters.get(key) ?? [];
				list.push(onStart);
				payStartWaiters.set(key, list);
			});
		},

		getLlmToolResults() {
			return llmToolResults.slice();
		},

		clearLlmToolResults() {
			llmToolResults.length = 0;
		},

		getReserveLog() {
			return reserveLog.slice();
		},

		resetAll,

		async close() {
			for (const timer of activeTimers) {
				clearTimeout(timer);
			}
			activeTimers.clear();
			await new Promise((resolve) => server.close(() => resolve()));
		},
	};
}
