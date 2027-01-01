import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

import { startLedger } from './ledger.mjs';
import { startN8n } from './n8n.mjs';
import { createSharedResources, SCENARIOS } from './scenarios.mjs';

function parseCliArgs() {
	const { values } = parseArgs({
		options: {
			image: { type: 'string' },
			only: { type: 'string' },
			keep: { type: 'boolean', default: false },
		},
		strict: true,
	});
	return values;
}

async function verifyNoKeyLeak(n8n, apiKey) {
	const executions = await n8n.listAllExecutions();
	let scannedExecutions = 0;

	for (const entry of executions) {
		const full = await n8n.getExecution(String(entry.id));
		scannedExecutions += 1;
		assert.ok(
			!full.rawText.includes(apiKey),
			`API key leaked in execution ${entry.id} payload`,
		);
	}

	const containerLogs = n8n.logs();
	assert.ok(!containerLogs.includes(apiKey), 'API key leaked in n8n container logs');

	return { scannedExecutions, logBytes: Buffer.byteLength(containerLogs, 'utf8') };
}

async function main() {
	const startedAt = Date.now();
	const opts = parseCliArgs();

	const selected = opts.only
		? SCENARIOS.filter((s) => s.name === opts.only || s.name.includes(opts.only))
		: SCENARIOS;

	if (selected.length === 0) {
		console.error(`No scenario matched --only "${opts.only}". Available scenarios:`);
		for (const s of SCENARIOS) {
			console.error(`  - ${s.name}`);
		}
		process.exit(1);
	}

	let ledger = null;
	let n8n = null;
	let cleanupN8n = null;
	let cleaning = false;

	async function shutdown(signal) {
		if (cleaning) return;
		cleaning = true;
		if (signal) {
			console.error(`\n[e2e] Received ${signal}, cleaning up...`);
		}
		try {
			cleanupN8n?.();
			n8n?.cleanup();
		} catch {
			// Best effort cleanup.
		}
		try {
			await ledger?.close();
		} catch {
			// Best effort cleanup.
		}
		if (signal) {
			process.exit(signal === 'SIGTERM' ? 143 : 130);
		}
	}

	process.on('SIGINT', () => {
		void shutdown('SIGINT');
	});
	process.on('SIGTERM', () => {
		void shutdown('SIGTERM');
	});

	let scenarioFailed = 0;
	let leakFailed = false;
	try {
		ledger = await startLedger();
		console.log(`[e2e] Ledger listening on ${ledger.localUrl} (container URL: ${ledger.dockerUrl})`);

		n8n = await startN8n({
			image: opts.image,
			keep: opts.keep,
			onCleanup: (fn) => {
				cleanupN8n = fn;
			},
		});
		console.log(`[e2e] n8n ready at ${n8n.baseUrl} (container: ${n8n.containerName})`);

		const resources = await createSharedResources(n8n, ledger);
		console.log('[e2e] Shared credentials and sub-workflows ready');

		for (const scenario of selected) {
			const t0 = Date.now();
			try {
				const detail = await scenario.run({ n8n, ledger, resources });
				const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
				const summary = detail ? ` ${JSON.stringify(detail)}` : '';
				console.log(`PASS  ${scenario.name} (${elapsed}s)${summary}`);
			} catch (error) {
				scenarioFailed += 1;
				const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
				console.error(`FAIL  ${scenario.name} (${elapsed}s): ${error?.message ?? error}`);
				if (error?.stack) {
					console.error(error.stack);
				}
			}
		}

		// Step 4: verify fake API key never leaked into any execution data or Docker logs.
		const leakT0 = Date.now();
		try {
			const leakStats = await verifyNoKeyLeak(n8n, ledger.apiKey);
			const elapsed = ((Date.now() - leakT0) / 1000).toFixed(2);
			console.log(
				`PASS  no-key-leak (${elapsed}s) scanned=${leakStats.scannedExecutions} executions, logBytes=${leakStats.logBytes}`,
			);
		} catch (error) {
			leakFailed = true;
			console.error(`FAIL  no-key-leak: ${error?.message ?? error}`);
		}
	} finally {
		await shutdown();
	}

	const totalSec = ((Date.now() - startedAt) / 1000).toFixed(2);
	const passedScenarios = selected.length - scenarioFailed;
	console.log(
		`\n[e2e] Done in ${totalSec}s: ${passedScenarios}/${selected.length} scenarios passed, no-key-leak=${leakFailed ? 'FAIL' : 'PASS'}`,
	);
	if (scenarioFailed > 0 || leakFailed) {
		process.exit(1);
	}
}

main().catch((error) => {
	console.error(error?.stack ?? error);
	process.exit(1);
});
