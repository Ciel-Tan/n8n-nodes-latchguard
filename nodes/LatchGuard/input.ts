import type { Json } from './guard';

const MAX_KEY_LENGTH = 256;
const UNSAFE_DETAIL_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export class BadInput extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BadInput';
	}
}

export function readKey(value: unknown, executionId: string | undefined): string {
	let raw: string;
	if (typeof value === 'string') {
		raw = value;
	} else if (typeof value === 'number' && Number.isFinite(value)) {
		raw = String(value);
	} else {
		throw new BadInput('Key must be a non-empty string or finite number.');
	}

	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new BadInput('Key must not be empty.');
	}
	if (trimmed === 'undefined' || trimmed === 'null' || trimmed.includes('[object Object]')) {
		throw new BadInput('Key expression resolved to an invalid placeholder value.');
	}
	if (trimmed.length > MAX_KEY_LENGTH) {
		throw new BadInput(`Key must be at most ${MAX_KEY_LENGTH} characters.`);
	}

	const normalizedExecutionId =
		typeof executionId === 'string' && executionId.trim().length > 0
			? executionId.trim()
			: undefined;
	if (normalizedExecutionId !== undefined && trimmed === normalizedExecutionId) {
		throw new BadInput(
			'Key must not match the current execution ID; use a stable job identifier such as an order or invoice ID.',
		);
	}

	return trimmed;
}

export function readDetails(rows: Array<{ name: string; value: unknown }>): Json {
	const details: Json = {};
	const seen = new Set<string>();

	for (const row of rows) {
		if (typeof row?.name !== 'string') {
			throw new BadInput('Detail name must be a non-empty string.');
		}
		const name = row.name.trim();
		if (name.length === 0) {
			throw new BadInput('Detail name must not be empty.');
		}
		if (UNSAFE_DETAIL_NAMES.has(name)) {
			throw new BadInput(`Detail name "${name}" is not allowed.`);
		}
		if (seen.has(name)) {
			throw new BadInput(`Duplicate detail name "${name}".`);
		}
		seen.add(name);
		details[name] = row.value;
	}

	return details;
}

export function childInput(item: Json, key: string, details: Json): Json {
	const output: Json = {};
	for (const [field, value] of Object.entries(item)) {
		if (field === 'latchguard' || field === 'latchguardNotPerformed') {
			continue;
		}
		output[field] = value;
	}
	output.latchguard = {
		key,
		details: { ...details },
	};
	return output;
}
