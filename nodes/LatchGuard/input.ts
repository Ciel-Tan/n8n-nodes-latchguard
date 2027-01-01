import type { Job, Json } from './guard';

const MAX_ACTION_LENGTH = 128;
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
	} else if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
		// Already rounded: two different IDs of this length can arrive as the same number.
		throw new BadInput('Key is a number too long to be exact. Send this ID as text instead.');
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
			'Key must not be the execution ID; use an order or invoice ID. If this is your order ID and only happens to match, run the workflow again: a new execution has another ID.',
		);
	}

	return trimmed;
}

export function readAction(value: unknown): string {
	const action = typeof value === 'string' ? value.trim() : '';
	if (action.length === 0) {
		throw new BadInput('Action Name must be a non-empty string.');
	}
	if (action.length > MAX_ACTION_LENGTH) {
		throw new BadInput(`Action Name must be at most ${MAX_ACTION_LENGTH} characters.`);
	}
	return action;
}

export function readWorkflowId(value: unknown): string {
	const raw =
		typeof value === 'object' && value !== null ? (value as { value?: unknown }).value : value;
	const workflowId = typeof raw === 'string' ? raw.trim() : '';
	if (workflowId.length === 0) {
		throw new BadInput('Workflow must be selected.');
	}
	return workflowId;
}

// An option that was added must hold a usable value. Falling back to the default would, for
// example, skip an approval because an expression came out empty.
export function readBoolean(
	options: Json,
	name: string,
	label: string,
	fallback: boolean,
): boolean {
	const value = name in options ? options[name] : fallback;
	if (typeof value !== 'boolean') {
		throw new BadInput(`${label} must be true or false.`);
	}
	return value;
}

export function readNumber(
	options: Json,
	name: string,
	label: string,
	fallback: number,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
): number {
	const value = name in options ? options[name] : fallback;
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new BadInput(`${label} must be a number.`);
	}
	return Math.min(max, Math.max(min, value));
}

export function readEffect(value: unknown): Job['effect'] {
	if (value === undefined || value === '') {
		return undefined;
	}
	if (value === 'read' || value === 'change' || value === 'delete' || value === 'payment') {
		return value;
	}
	throw new BadInput('Effect must be read, change, delete or payment.');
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
		if (field === 'latchguard' || field === 'latchguardNotPerformed' || field === '__proto__') {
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
