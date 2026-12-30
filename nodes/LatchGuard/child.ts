import type { ExecuteWorkflowData, INodeExecutionData } from 'n8n-workflow';

import type { ChildResult, Json } from './guard';

const NOT_STARTED_MESSAGES: ReadonlySet<string> = new Set([
	'Workflow is not active and cannot be executed.',
	'Workflow does not exist.',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasValue(value: unknown): boolean {
	return value !== undefined && value !== null && value !== '';
}

function isNotStartedError(error: unknown, workflowId: string): boolean {
	if (!isRecord(error) || typeof error.message !== 'string') {
		return false;
	}
	if (!NOT_STARTED_MESSAGES.has(error.message)) {
		return false;
	}
	if (hasValue(error.executionId)) {
		return false;
	}
	if (!isRecord(error.extra) || hasValue(error.extra.executionId)) {
		return false;
	}
	return workflowId.length > 0 && error.extra.workflowId === workflowId;
}

function extractMessage(error: unknown): string {
	if (error instanceof Error && typeof error.message === 'string' && error.message.trim()) {
		return error.message.trim();
	}
	if (isRecord(error) && typeof error.message === 'string' && error.message.trim()) {
		return error.message.trim();
	}
	if (typeof error === 'string' && error.trim()) {
		return error.trim();
	}
	return 'Unknown sub-workflow error';
}

function saysNotPerformed(json: unknown): boolean {
	return isRecord(json) && json.latchguardNotPerformed === true;
}

function isErrorItem(item: INodeExecutionData): boolean {
	const error: unknown = item?.error ?? (isRecord(item?.json) ? item.json.error : undefined);
	// An API that succeeded may answer with an empty list or object of errors.
	return typeof error === 'object' && error !== null && !(error instanceof Error)
		? Object.keys(error).length > 0
		: Boolean(error);
}

export async function readChild(
	call: () => Promise<ExecuteWorkflowData>,
	workflowId: string,
	unpark: () => void,
): Promise<ChildResult> {
	let result: ExecuteWorkflowData;
	try {
		result = await call();
	} catch (error: unknown) {
		if (isNotStartedError(error, workflowId)) {
			return { kind: 'not_started' };
		}
		return { kind: 'failed', message: extractMessage(error) };
	}

	if (result.waitTill) {
		unpark();
		return { kind: 'paused' };
	}

	const branches = Array.isArray(result.data) ? result.data : [];
	const branch = branches[0];
	const everyItem = branches.flatMap((each) => each ?? []);
	const notPerformed =
		everyItem.length === 1 && branch?.length === 1 && saysNotPerformed(everyItem[0]?.json);
	const failure = everyItem.find(isErrorItem);
	if (failure && !notPerformed) {
		// With On Error set to continue, n8n ends the sub-workflow as a success and marks the item.
		return { kind: 'failed', message: extractMessage(failure.error ?? failure.json.error) };
	}
	if (!Array.isArray(branch) || branch.length === 0) {
		return { kind: 'finished', items: [] };
	}

	const items: Json[] = branch.map((entry) => {
		const json = entry?.json;
		return isRecord(json) ? json : {};
	});

	if (notPerformed) {
		return { kind: 'not_performed' };
	}

	return { kind: 'finished', items };
}
