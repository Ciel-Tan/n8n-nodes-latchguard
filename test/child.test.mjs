import assert from 'node:assert/strict';
import test from 'node:test';

import { readChild } from '../dist/nodes/LatchGuard/child.js';

test('readChild returns finished with first-branch JSON items', async () => {
	let unparked = 0;
	const result = await readChild(
		async () => ({
			executionId: 'sub-1',
			data: [
				[{ json: { charged: true, id: 1 } }, { json: { charged: true, id: 2 } }],
				[{ json: { ignoredSecondBranch: true } }],
			],
		}),
		'wf-child',
		() => {
			unparked++;
		},
	);

	assert.deepEqual(result, {
		kind: 'finished',
		items: [
			{ charged: true, id: 1 },
			{ charged: true, id: 2 },
		],
	});
	assert.equal(unparked, 0);
});

test('readChild returns finished with empty items when first branch is null, empty, or absent', async () => {
	for (const data of [[null], [[]], []]) {
		const result = await readChild(
			async () => ({ executionId: 'sub-empty', data }),
			'wf-child',
			() => {
				throw new Error('unpark should not be called');
			},
		);
		assert.deepEqual(result, { kind: 'finished', items: [] });
	}
});

test('readChild returns not_performed only for a single item with strict boolean latchguardNotPerformed === true', async () => {
	const single = await readChild(
		async () => ({
			executionId: 'sub-np',
			data: [[{ json: { latchguardNotPerformed: true, reason: 'card_declined' } }]],
		}),
		'wf-child',
		() => {
			throw new Error('unpark should not be called');
		},
	);
	assert.deepEqual(single, { kind: 'not_performed' });

	const twoItems = await readChild(
		async () => ({
			executionId: 'sub-two',
			data: [[{ json: { latchguardNotPerformed: true } }, { json: { ok: true } }]],
		}),
		'wf-child',
		() => {},
	);
	assert.deepEqual(twoItems, {
		kind: 'finished',
		items: [{ latchguardNotPerformed: true }, { ok: true }],
	});

	const stringTrue = await readChild(
		async () => ({
			executionId: 'sub-str',
			data: [[{ json: { latchguardNotPerformed: 'true' } }]],
		}),
		'wf-child',
		() => {},
	);
	assert.deepEqual(stringTrue, {
		kind: 'finished',
		items: [{ latchguardNotPerformed: 'true' }],
	});
});

test('readChild returns paused and calls unpark exactly once when waitTill is set', async () => {
	let unparkCalls = 0;
	const result = await readChild(
		async () => ({
			executionId: 'sub-wait',
			data: [[{ json: { partial: true } }]],
			waitTill: new Date('2027-01-01T00:00:00.000Z'),
		}),
		'wf-child',
		() => {
			unparkCalls++;
		},
	);

	assert.deepEqual(result, { kind: 'paused' });
	assert.equal(unparkCalls, 1);
});

test('readChild returns not_started only when all three proofs hold', async () => {
	for (const message of [
		'Workflow is not active and cannot be executed.',
		'Workflow does not exist.',
	]) {
		const result = await readChild(
			async () => {
				const err = new Error(message);
				err.extra = { workflowId: 'wf-child' };
				throw err;
			},
			'wf-child',
			() => {
				throw new Error('unpark should not be called');
			},
		);
		assert.deepEqual(result, { kind: 'not_started' });
	}
});

test('readChild returns failed when any proof for not_started is missing or differs', async () => {
	// Proof 2 fails: error has executionId directly
	const withExecId = await readChild(
		async () => {
			const err = new Error('Workflow is not active and cannot be executed.');
			err.executionId = 'exec-sub-1';
			err.extra = { workflowId: 'wf-child' };
			throw err;
		},
		'wf-child',
		() => {},
	);
	assert.deepEqual(withExecId, {
		kind: 'failed',
		message: 'Workflow is not active and cannot be executed.',
	});

	// Proof 2 fails: error has extra.executionId
	const withExtraExecId = await readChild(
		async () => {
			const err = new Error('Workflow does not exist.');
			err.extra = { workflowId: 'wf-child', executionId: 'exec-sub-2' };
			throw err;
		},
		'wf-child',
		() => {},
	);
	assert.deepEqual(withExtraExecId, {
		kind: 'failed',
		message: 'Workflow does not exist.',
	});

	// Proof 3 fails: extra.workflowId points to a different workflow (grandchild)
	const differentWorkflowId = await readChild(
		async () => {
			const err = new Error('Workflow does not exist.');
			err.extra = { workflowId: 'wf-grandchild' };
			throw err;
		},
		'wf-child',
		() => {},
	);
	assert.deepEqual(differentWorkflowId, {
		kind: 'failed',
		message: 'Workflow does not exist.',
	});

	// Proof 3 fails: extra missing
	const missingExtra = await readChild(
		async () => {
			throw new Error('Workflow does not exist.');
		},
		'wf-child',
		() => {},
	);
	assert.deepEqual(missingExtra, {
		kind: 'failed',
		message: 'Workflow does not exist.',
	});

	// Proof 1 fails: different error message
	const differentMessage = await readChild(
		async () => {
			const err = new Error('Stripe returned 500');
			err.extra = { workflowId: 'wf-child' };
			throw err;
		},
		'wf-child',
		() => {},
	);
	assert.deepEqual(differentMessage, {
		kind: 'failed',
		message: 'Stripe returned 500',
	});
});

test('readChild returns failed when an item on any output is marked as an error', async () => {
	const failed = [
		// On Error: Continue (using error output), with nothing connected to it.
		[[], [{ json: { order: 1, error: 'Payment declined' } }]],
		// On Error: Continue.
		[[{ json: { error: { message: 'Payment declined', status: 500 } } }]],
		[[{ json: {}, error: new Error('Payment declined') }]],
		// One of several.
		[[{ json: { paid: true } }, { json: { error: 'Payment declined' } }]],
	];
	for (const data of failed) {
		const result = await readChild(async () => ({ executionId: '7', data }), 'wf-1', () => {});
		assert.deepEqual(result, { kind: 'failed', message: 'Payment declined' });
	}

	const fine = [
		[[{ json: { paid: true, error: null } }]],
		[[{ json: { paid: true, error: [] } }]],
		[[{ json: { paid: true, error: {} } }]],
		[[], [{ json: { skipped: true } }]],
	];
	for (const data of fine) {
		const result = await readChild(async () => ({ executionId: '7', data }), 'wf-1', () => {});
		assert.equal(result.kind, 'finished');
	}

	const declined = await readChild(
		async () => ({
			executionId: '7',
			data: [[{ json: { latchguardNotPerformed: true, error: 'Payment declined' } }]],
		}),
		'wf-1',
		() => {},
	);
	assert.deepEqual(declined, { kind: 'not_performed' });

	const both = await readChild(
		async () => ({
			executionId: '7',
			data: [[{ json: { latchguardNotPerformed: true } }], [{ json: { error: 'timeout' } }]],
		}),
		'wf-1',
		() => {},
	);
	assert.deepEqual(both, { kind: 'failed', message: 'timeout' });
});
