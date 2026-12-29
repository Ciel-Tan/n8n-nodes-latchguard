import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function getPackFiles() {
	const npmCli = resolveNpmCli();
	const raw = execFileSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], {
		cwd: repoRoot,
		encoding: 'utf8',
	});
	const parsed = JSON.parse(raw);
	assert.ok(Array.isArray(parsed) && parsed.length === 1, 'Expected one npm pack entry');
	return parsed[0].files.map((entry) => entry.path).sort();
}

test('package.json metadata and dependency constraints', () => {
	const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

	assert.equal(pkg.name, 'n8n-nodes-latchguard');
	assert.equal(pkg.license, 'MIT');
	assert.equal(pkg.dependencies, undefined);
	assert.deepEqual(pkg.peerDependencies, { 'n8n-workflow': '*' });
	assert.equal(pkg.repository?.url, 'git+https://github.com/Ciel-Tan/n8n-nodes-latchguard.git');
	assert.deepEqual(pkg.author, {
		name: 'Cieltan',
		email: 'support@appswharf.com',
	});
	assert.equal(pkg.n8n?.strict, true);

	for (const [dep, version] of Object.entries(pkg.devDependencies ?? {})) {
		assert.match(
			version,
			/^\d+\.\d+\.\d+$/,
			`Expected devDependency "${dep}" to be pinned to an exact version, got "${version}"`,
		);
	}
});

test('npm pack dry-run includes only expected distribution files', () => {
	const files = getPackFiles();

	for (const file of files) {
		assert.ok(!file.endsWith('.map'), `Unexpected sourcemap in tarball: ${file}`);
		assert.ok(!file.includes('tsbuildinfo'), `Unexpected tsbuildinfo in tarball: ${file}`);
		assert.ok(!file.startsWith('test/'), `Unexpected test file in tarball: ${file}`);
		assert.ok(!file.startsWith('e2e/'), `Unexpected e2e file in tarball: ${file}`);
	}

	const expected = [
		'LICENSE',
		'README.md',
		'dist/credentials/LatchGuardApi.credentials.d.ts',
		'dist/credentials/LatchGuardApi.credentials.js',
		'dist/nodes/LatchGuard/LatchGuard.node.d.ts',
		'dist/nodes/LatchGuard/LatchGuard.node.js',
		'dist/nodes/LatchGuard/LatchGuard.node.json',
		'dist/nodes/LatchGuard/api.d.ts',
		'dist/nodes/LatchGuard/api.js',
		'dist/nodes/LatchGuard/child.d.ts',
		'dist/nodes/LatchGuard/child.js',
		'dist/nodes/LatchGuard/guard.d.ts',
		'dist/nodes/LatchGuard/guard.js',
		'dist/nodes/LatchGuard/input.d.ts',
		'dist/nodes/LatchGuard/input.js',
		'dist/nodes/LatchGuard/latchguard.dark.svg',
		'dist/nodes/LatchGuard/latchguard.svg',
		'dist/nodes/LatchGuard/messages.d.ts',
		'dist/nodes/LatchGuard/messages.js',
		'dist/package.json',
		'package.json',
	].sort();

	assert.deepEqual(files, expected);
});
