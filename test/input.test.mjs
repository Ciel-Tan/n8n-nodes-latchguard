import assert from 'node:assert/strict';
import test from 'node:test';

import { BadInput, childInput, readDetails, readKey } from '../dist/nodes/LatchGuard/input.js';

test('readKey converts finite numbers and trims valid strings', () => {
	assert.equal(readKey(1042, 'exec-1'), '1042');
	assert.equal(readKey(0, 'exec-1'), '0');
	assert.equal(readKey(-42.5, 'exec-1'), '-42.5');
	assert.equal(readKey(' A-1 ', 'exec-1'), 'A-1');
	assert.equal(readKey('x'.repeat(256), undefined), 'x'.repeat(256));
	assert.equal(readKey('exec-1', undefined), 'exec-1');
	assert.equal(readKey('exec-1', ''), 'exec-1');
});

test('readKey rejects empty, non-primitive, invalid, oversized, or executionId keys', () => {
	const rejected = [
		'',
		'  ',
		'\t\n',
		undefined,
		null,
		true,
		false,
		{},
		[],
		Symbol('k'),
		() => 'k',
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		'undefined',
		' null ',
		'[object Object]',
		'order-[object Object]-1',
		'x'.repeat(257),
	];

	for (const value of rejected) {
		assert.throws(
			() => readKey(value, 'exec-99'),
			(err) => err instanceof BadInput && err.message.length > 0,
			`Expected readKey to reject ${String(value)}`,
		);
	}

	assert.throws(
		() => readKey('exec-99', 'exec-99'),
		(err) => err instanceof BadInput && err.message.length > 0,
	);
	assert.throws(
		() => readKey(' exec-99 ', 'exec-99'),
		(err) => err instanceof BadInput && err.message.length > 0,
	);
});

test('readDetails trims names, preserves values, and rejects empty, duplicate, or unsafe names', () => {
	assert.deepEqual(readDetails([]), {});
	assert.deepEqual(
		readDetails([
			{ name: ' amount ', value: 1999 },
			{ name: 'email', value: 'buyer@example.com' },
		]),
		{ amount: 1999, email: 'buyer@example.com' },
	);

	assert.throws(
		() => readDetails([{ name: '', value: '1' }]),
		(err) => err instanceof BadInput && err.message.length > 0,
	);
	assert.throws(
		() => readDetails([{ name: '   ', value: '1' }]),
		(err) => err instanceof BadInput && err.message.length > 0,
	);
	assert.throws(
		() =>
			readDetails([
				{ name: 'amount', value: '10' },
				{ name: ' amount ', value: '20' },
			]),
		(err) => err instanceof BadInput && err.message.length > 0,
	);

	for (const unsafe of ['__proto__', 'constructor', 'prototype']) {
		assert.throws(
			() => readDetails([{ name: unsafe, value: 'bad' }]),
			(err) => err instanceof BadInput && err.message.length > 0,
			`Expected readDetails to reject ${unsafe}`,
		);
	}
});

test('childInput strips existing latchguard keys, injects key and details, and does not mutate input', () => {
	const original = {
		orderId: 'ord-1',
		amount: 50,
		latchguard: { key: 'spoofed', details: { spoof: true } },
		latchguardNotPerformed: true,
	};
	const details = { amount: 50, currency: 'USD' };

	const result = childInput(original, 'ord-1', details);

	assert.deepEqual(result, {
		orderId: 'ord-1',
		amount: 50,
		latchguard: {
			key: 'ord-1',
			details: { amount: 50, currency: 'USD' },
		},
	});
	assert.equal('latchguardNotPerformed' in result, false);

	// Original object must remain untouched
	assert.deepEqual(original, {
		orderId: 'ord-1',
		amount: 50,
		latchguard: { key: 'spoofed', details: { spoof: true } },
		latchguardNotPerformed: true,
	});
});
