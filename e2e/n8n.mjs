import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE_REPO = 'n8nio/n8n';
const DEFAULT_IMAGE = `${IMAGE_REPO}:2.49.9`;

function resolveImage(raw) {
	if (!raw) return DEFAULT_IMAGE;
	return raw.includes('/') || raw.includes(':') ? raw : `${IMAGE_REPO}:${raw}`;
}

const OWNER = {
	email: 'e2e@example.com',
	firstName: 'E2E',
	lastName: 'Runner',
	password: 'E2ePassword123!',
};

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveNpmCli() {
	if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) {
		return process.env.npm_execpath;
	}
	const nodeDir = path.dirname(process.execPath);
	const candidates = [
		path.resolve(nodeDir, '../lib/node_modules/npm/bin/npm-cli.js'),
		path.resolve(nodeDir, 'node_modules/npm/bin/npm-cli.js'),
	];
	const found = candidates.find((candidate) => existsSync(candidate));
	if (!found) {
		throw new Error(`Could not locate npm-cli.js beside ${process.execPath}`);
	}
	return found;
}

function parseNullString(buf, start, length) {
	const slice = buf.subarray(start, start + length);
	const zeroIdx = slice.indexOf(0);
	return (zeroIdx === -1 ? slice : slice.subarray(0, zeroIdx)).toString('utf8');
}

function parseOctal(buf, start, length) {
	const raw = parseNullString(buf, start, length).trim();
	if (!raw) return 0;
	return Number.parseInt(raw, 8);
}

function parsePaxHeaders(text) {
	const headers = {};
	let offset = 0;
	while (offset < text.length) {
		const spaceIdx = text.indexOf(' ', offset);
		if (spaceIdx === -1) break;
		const recordLen = Number.parseInt(text.slice(offset, spaceIdx), 10);
		if (!Number.isFinite(recordLen) || recordLen <= 0) break;
		const record = text.slice(spaceIdx + 1, offset + recordLen - 1);
		const eqIdx = record.indexOf('=');
		if (eqIdx !== -1) {
			headers[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
		}
		offset += recordLen;
	}
	return headers;
}

/** Pure-Node POSIX ustar/pax .tgz extractor (strips leading `package/`). */
function unpackPackageTgz(tgzPath, destDir) {
	const tar = zlib.gunzipSync(readFileSync(tgzPath));
	let offset = 0;
	let nextLongName = null;
	let nextPax = null;

	mkdirSync(destDir, { recursive: true });
	if (process.platform !== 'win32') {
		chmodSync(destDir, 0o755);
	}

	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		offset += 512;

		let allZero = true;
		for (let i = 0; i < 512; i++) {
			if (header[i] !== 0) {
				allZero = false;
				break;
			}
		}
		if (allZero) break;

		const size = parseOctal(header, 124, 12);
		const typeflag = String.fromCharCode(header[156]);
		const namePart = parseNullString(header, 0, 100);
		const prefixPart = parseNullString(header, 345, 155);
		let entryName = prefixPart ? `${prefixPart}/${namePart}` : namePart;

		const contentEnd = offset + size;
		const data = tar.subarray(offset, contentEnd);
		offset += Math.ceil(size / 512) * 512;

		if (typeflag === 'L') {
			nextLongName = data.toString('utf8').replace(/\0+$/, '');
			continue;
		}
		if (typeflag === 'x') {
			nextPax = parsePaxHeaders(data.toString('utf8'));
			continue;
		}
		if (typeflag === 'g') {
			continue;
		}

		if (nextPax?.path) {
			entryName = nextPax.path;
		} else if (nextLongName) {
			entryName = nextLongName;
		}
		nextLongName = null;
		nextPax = null;

		const normalized = entryName.replace(/^\.\//, '').replace(/^package\//, '');
		if (!normalized) continue;

		const outPath = path.resolve(destDir, normalized);
		if (!outPath.startsWith(path.resolve(destDir) + path.sep)) {
			throw new Error(`Unsafe tar entry path: ${entryName}`);
		}

		if (typeflag === '5') {
			mkdirSync(outPath, { recursive: true });
			if (process.platform !== 'win32') chmodSync(outPath, 0o755);
			continue;
		}
		if (typeflag === '0' || typeflag === '\0') {
			const parentDir = path.dirname(outPath);
			mkdirSync(parentDir, { recursive: true });
			writeFileSync(outPath, data);
			if (process.platform !== 'win32') chmodSync(outPath, 0o644);
		}
	}
}

function packAndUnpackExtension(tmpDir) {
	const packDir = path.join(tmpDir, 'pack');
	const customDir = path.join(tmpDir, 'custom');
	const pkgDir = path.join(customDir, 'n8n-nodes-latchguard');
	mkdirSync(packDir, { recursive: true });
	mkdirSync(customDir, { recursive: true });

	const npmCli = resolveNpmCli();
	execFileSync(process.execPath, [npmCli, 'pack', '--pack-destination', packDir], {
		cwd: repoRoot,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});

	const tgzFiles = readdirSync(packDir).filter((name) => name.endsWith('.tgz'));
	if (tgzFiles.length !== 1) {
		throw new Error(`Expected one .tgz from npm pack, found ${tgzFiles.length}`);
	}

	unpackPackageTgz(path.join(packDir, tgzFiles[0]), pkgDir);

	if (process.platform !== 'win32') {
		chmodSync(tmpDir, 0o755);
		chmodSync(customDir, 0o755);
	}

	const expectedNode = path.join(pkgDir, 'dist', 'nodes', 'LatchGuard', 'LatchGuard.node.js');
	if (!existsSync(expectedNode)) {
		throw new Error(`Unpacked package is missing ${expectedNode}`);
	}

	return { tmpDir, customDir, pkgDir };
}

function runDocker(args, { allowFailure = false } = {}) {
	const result = spawnSync('docker', args, {
		encoding: 'utf8',
		shell: false,
	});
	if (result.error) {
		if (allowFailure) return result;
		throw new Error(`Docker invocation failed: ${result.error.message}`);
	}
	if (result.status !== 0 && !allowFailure) {
		const stderr = (result.stderr || result.stdout || '').trim();
		throw new Error(`docker ${args.join(' ')} exited with ${result.status}: ${stderr}`);
	}
	return result;
}

export function ensureDockerAvailable() {
	const res = spawnSync('docker', ['info'], {
		encoding: 'utf8',
		shell: false,
	});
	if (res.error || res.status !== 0) {
		console.error('Docker is required to run the real n8n E2E suite, but is not available or not running.');
		console.error('Install/start Docker:');
		console.error('  - macOS / Windows: Install and start Docker Desktop (https://www.docker.com/products/docker-desktop/)');
		console.error('  - Linux: Install Docker Engine and start the daemon (`sudo systemctl start docker`)');
		process.exit(1);
	}
}

/** Decode n8n flatted JSON string into plain JS value (handles circular refs safely). */
export function parseFlatted(raw) {
	if (typeof raw !== 'string') return raw;
	const arr = JSON.parse(raw);
	if (!Array.isArray(arr) || arr.length === 0) return arr;

	const cache = new Map();

	function reviveIndex(idx) {
		if (cache.has(idx)) return cache.get(idx);
		const value = arr[idx];
		if (value === null || typeof value !== 'object') {
			return value;
		}
		if (Array.isArray(value)) {
			const out = [];
			cache.set(idx, out);
			for (let i = 0; i < value.length; i++) {
				const entry = value[i];
				out[i] = typeof entry === 'string' ? reviveIndex(Number(entry)) : reviveValue(entry);
			}
			return out;
		}
		const out = {};
		cache.set(idx, out);
		for (const [k, v] of Object.entries(value)) {
			out[k] = typeof v === 'string' ? reviveIndex(Number(v)) : reviveValue(v);
		}
		return out;
	}

	function reviveValue(val) {
		if (val === null || typeof val !== 'object') return val;
		if (Array.isArray(val)) {
			return val.map((entry) => (typeof entry === 'string' ? reviveIndex(Number(entry)) : reviveValue(entry)));
		}
		const out = {};
		for (const [k, v] of Object.entries(val)) {
			out[k] = typeof v === 'string' ? reviveIndex(Number(v)) : reviveValue(v);
		}
		return out;
	}

	return reviveIndex(0);
}

export async function startN8n(options = {}) {
	const image = resolveImage(options.image);
	const keep = Boolean(options.keep);
	const onCleanup = typeof options.onCleanup === 'function' ? options.onCleanup : undefined;

	ensureDockerAvailable();
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lg-n8n-e2e-'));
	const containerName = `lg-n8n-e2e-${randomBytes(4).toString('hex')}`;
	let cleanedUp = false;
	let baseUrl = '';
	let authCookie = '';

	function cleanup() {
		if (cleanedUp) return;
		cleanedUp = true;
		if (keep) {
			console.log(`[e2e] --keep set; leaving container ${containerName} and ${tmpDir}`);
			return;
		}
		runDocker(['rm', '-f', containerName], { allowFailure: true });
		try {
			rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Best effort temp directory cleanup.
		}
	}

	onCleanup?.(cleanup);

	try {
		const { customDir } = packAndUnpackExtension(tmpDir);
		runDocker([
			'run',
			'-d',
			'--name',
			containerName,
			'-p',
			'127.0.0.1::5678',
			'--add-host',
			'host.docker.internal:host-gateway',
			'-v',
			`${customDir}:/custom:ro`,
			'-e',
			'N8N_CUSTOM_EXTENSIONS=/custom',
			'-e',
			'N8N_DIAGNOSTICS_ENABLED=false',
			'-e',
			'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
			'-e',
			'N8N_TEMPLATES_ENABLED=false',
			'-e',
			'N8N_PERSONALIZATION_ENABLED=false',
			'-e',
			'N8N_SECURE_COOKIE=false',
			image,
		]);

		function resolveHostPort() {
			const portRes = runDocker(['port', containerName, '5678/tcp']);
			const match = portRes.stdout.trim().match(/:(\d+)$/m);
			if (!match) {
				throw new Error(`Could not determine mapped port for ${containerName}: ${portRes.stdout}`);
			}
			return Number(match[1]);
		}

		async function waitForHealth(timeoutMs = 60_000) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				try {
					const res = await fetch(`${baseUrl}/rest/settings`);
					if (res.ok) {
						const ct = res.headers.get('content-type') ?? '';
						if (ct.includes('application/json')) {
							const json = await res.json();
							if (json && typeof json === 'object' && json.data) {
								return;
							}
						}
					}
				} catch {
					// Not ready yet.
				}
				await sleep(250);
			}
			const logsOut = runDocker(['logs', '--tail', '80', containerName], { allowFailure: true });
			throw new Error(
				`n8n container ${containerName} did not become healthy in ${timeoutMs}ms.\n${logsOut.stdout}\n${logsOut.stderr}`,
			);
		}

		async function rest(method, apiPath, body, { requireAuth = true } = {}) {
			const headers = {};
			if (body !== undefined) {
				headers['Content-Type'] = 'application/json';
			}
			if (requireAuth && authCookie) {
				headers.Cookie = authCookie;
			}
			const res = await fetch(`${baseUrl}${apiPath}`, {
				method,
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
			});
			const text = await res.text();
			let json = null;
			if (text) {
				try {
					json = JSON.parse(text);
				} catch {
					json = null;
				}
			}
			if (!res.ok) {
				throw new Error(`n8n REST ${method} ${apiPath} failed (${res.status}): ${text.slice(0, 500)}`);
			}
			return { status: res.status, headers: res.headers, json, text };
		}

		function captureCookies(headers) {
			const setCookies =
				typeof headers.getSetCookie === 'function'
					? headers.getSetCookie()
					: [headers.get('set-cookie')].filter(Boolean);
			const cookieParts = setCookies.map((c) => c.split(';')[0]).filter(Boolean);
			if (cookieParts.length > 0) {
				authCookie = cookieParts.join('; ');
			}
			return cookieParts.length > 0;
		}

		async function login() {
			const res = await rest(
				'POST',
				'/rest/login',
				{
					emailOrLdapLoginId: OWNER.email,
					password: OWNER.password,
				},
				{ requireAuth: false },
			);
			if (!captureCookies(res.headers) && !authCookie) {
				const hdrs = Object.fromEntries(res.headers.entries());
				throw new Error(
					`n8n login did not return a session cookie (status=${res.status}, headers=${JSON.stringify(hdrs)}, body=${res.text.slice(0, 300)})`,
				);
			}
		}

		baseUrl = `http://127.0.0.1:${resolveHostPort()}`;
		await waitForHealth();
		const setupRes = await rest('POST', '/rest/owner/setup', OWNER, { requireAuth: false });
		captureCookies(setupRes.headers);
		await login();

		return {
			containerName,
			get baseUrl() {
				return baseUrl;
			},

			rest,

			async createCredential({ name, type, data }) {
				const res = await rest('POST', '/rest/credentials', { name, type, data });
				return res.json?.data ?? res.json;
			},

			async testCredential({ id, type, data }) {
				const res = await rest('POST', '/rest/credentials/test', {
					credentials: { id, type, data },
				});
				return res.json?.data ?? res.json;
			},

			async createWorkflow(definition) {
				const payload = {
					name: definition.name,
					nodes: definition.nodes,
					connections: definition.connections,
					settings: definition.settings ?? { executionOrder: 'v1' },
					active: false,
				};
				const res = await rest('POST', '/rest/workflows', payload);
				return res.json?.data ?? res.json;
			},

			async activateWorkflow(id, versionId) {
				const body = versionId ? { versionId } : {};
				const res = await rest('POST', `/rest/workflows/${encodeURIComponent(id)}/activate`, body);
				const data = res.json?.data ?? res.json;
				if (!data?.active) {
					throw new Error(
						`Workflow ${id} did not activate (versionId=${versionId}): ${res.text.slice(0, 400)}`,
					);
				}
				return data;
			},

			async triggerWebhook(webhookPath, payload, { method = 'POST', waitRegisteredMs = 5_000 } = {}) {
				const cleanPath = webhookPath.replace(/^\/+/, '');
				const deadline = Date.now() + waitRegisteredMs;
				while (true) {
					const res = await fetch(`${baseUrl}/webhook/${cleanPath}`, {
						method,
						headers: { 'Content-Type': 'application/json' },
						body: method === 'GET' ? undefined : JSON.stringify(payload ?? {}),
					});
					const text = await res.text();
					if (res.status === 404 && text.includes('not registered') && Date.now() < deadline) {
						await sleep(50);
						continue;
					}
					let json = null;
					try {
						json = JSON.parse(text);
					} catch {
						json = null;
					}
					return { status: res.status, text, json };
				}
			},

			async listExecutions(workflowId, limit = 50) {
				const safeLimit = Math.min(100, Math.max(1, limit));
				const filter = workflowId ? `&filter=${encodeURIComponent(JSON.stringify({ workflowId }))}` : '';
				const res = await rest('GET', `/rest/executions?limit=${safeLimit}${filter}`);
				const data = res.json?.data;
				if (Array.isArray(data?.results)) return data.results;
				if (Array.isArray(data)) return data;
				return [];
			},

			async listAllExecutions() {
				const all = [];
				let lastId = undefined;
				while (true) {
					const cursor = lastId ? `&lastId=${encodeURIComponent(lastId)}` : '';
					const res = await rest('GET', `/rest/executions?limit=100${cursor}`);
					const data = res.json?.data;
					const batch = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : [];
					if (batch.length === 0) break;
					all.push(...batch);
					if (batch.length < 100) break;
					lastId = String(batch[batch.length - 1].id);
				}
				return all;
			},

			async getExecution(id) {
				const res = await rest('GET', `/rest/executions/${encodeURIComponent(id)}`);
				const exec = res.json?.data ?? res.json;
				const parsedData = exec?.data ? parseFlatted(exec.data) : null;
				return { ...exec, parsedData, rawText: res.text };
			},

			async waitForNewExecution(workflowId, knownIds, timeoutMs = 45_000) {
				const deadline = Date.now() + timeoutMs;
				while (Date.now() < deadline) {
					const list = await this.listExecutions(workflowId, 20);
					const fresh = list.find((e) => !knownIds.has(String(e.id)));
					if (fresh) {
						return await this.waitForExecution(String(fresh.id), Math.max(5_000, deadline - Date.now()));
					}
					await sleep(200);
				}
				throw new Error(`Timed out waiting for a new execution of workflow ${workflowId}`);
			},

			async waitForExecution(id, timeoutMs = 45_000) {
				const deadline = Date.now() + timeoutMs;
				const terminalStatuses = new Set(['success', 'error', 'crashed', 'canceled', 'waiting']);
				while (Date.now() < deadline) {
					const exec = await this.getExecution(id);
					if (terminalStatuses.has(exec.status) || exec.finished === true) {
						return exec;
					}
					await sleep(200);
				}
				throw new Error(`Timed out waiting for execution ${id} to finish`);
			},

			async retryExecution(id, { loadWorkflow = false } = {}) {
				const res = await rest('POST', `/rest/executions/${encodeURIComponent(id)}/retry`, {
					loadWorkflow,
				});
				return res.json?.data ?? res.json;
			},

			async killAndRestart() {
				runDocker(['kill', containerName]);
				runDocker(['start', containerName]);
				baseUrl = `http://127.0.0.1:${resolveHostPort()}`;
				await waitForHealth();
				await login();
			},

			logs() {
				const res = runDocker(['logs', containerName], { allowFailure: true });
				return `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
			},

			cleanup,
		};
	} catch (error) {
		cleanup();
		throw error;
	}
}
