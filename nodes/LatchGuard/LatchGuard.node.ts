import { randomUUID } from 'node:crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	INode,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

import { createApi, type Clock, type Http } from './api';
import { readChild } from './child';
import { isHeld, runJobs, type Job, type Json, type Outcome, type Settings } from './guard';
import {
	BadInput,
	childInput,
	readAction,
	readBoolean,
	readDetails,
	readEffect,
	readKey,
	readNumber,
	readWorkflowId,
} from './input';
import { errorOf, type ErrorOutcome } from './messages';

const DEFAULT_BASE_URL = 'https://latchguard-api.appswharf.com';
const SLEEP_CHUNK_MS = 1_000;
const HTTP_TIMEOUT_MS = 10_000;
const NO_OTHER_KEY =
	' Do not call this tool with another Key for the same job. Tell the user what happened.';

function isPlainObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function selectPrimaryError(errors: Array<{ itemIndex: number; outcome: ErrorOutcome }>): {
	itemIndex: number;
	outcome: ErrorOutcome;
} {
	const stopping = errors.find((entry) => !isHeld(entry.outcome.code));
	return stopping ?? errors[0];
}

function buildErrorOutput(
	node: INode,
	outcome: ErrorOutcome,
	key: string,
	itemIndex: number,
	isTool: boolean,
): INodeExecutionData {
	if (isTool) {
		return {
			json: {
				// Read by a model, which would otherwise try the same action under another Key.
				error: `${outcome.message} ${outcome.description}${outcome.code === 'BAD_INPUT' ? '' : NO_OTHER_KEY}`,
				latchguard: {
					key,
					code: outcome.code,
				},
			},
			pairedItem: { item: itemIndex },
		};
	}

	return {
		json: {
			error: outcome.message,
			latchguard: {
				key,
				code: outcome.code,
			},
		},
		error: new NodeOperationError(node, outcome.message, {
			description: outcome.description,
			itemIndex,
		}),
		pairedItem: { item: itemIndex },
	};
}

export class LatchGuard implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'LatchGuard',
		name: 'latchGuard',
		icon: { light: 'file:latchguard.svg', dark: 'file:latchguard.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["action"]}}',
		description:
			'Run an action once per key: no duplicate charges or emails when a workflow is retried',
		defaults: {
			name: 'LatchGuard',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'latchGuardApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Run Once',
						value: 'runOnce',
						action: 'Run an action once per key',
						description: 'Run a sub-workflow once per key using LatchGuard',
					},
				],
				default: 'runOnce',
			},
			{
				displayName: 'Action Name',
				name: 'action',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'charge_order',
				description:
					'Name shown in LatchGuard and matched by approval rules. Changing it forgets previous keys. Up to 128 characters.',
			},
			{
				displayName: 'Key',
				name: 'key',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'order_12345',
				description:
					'What identifies this job, such as an order or invoice ID. Not the execution ID, the time or a random value. LatchGuard remembers it per action name, for 24 hours unless you raise it in your project settings.',
			},
			{
				displayName: 'Workflow',
				name: 'workflowId',
				type: 'workflowSelector',
				required: true,
				default: '',
				description: 'Sub-workflow that contains the action to run once',
			},
			{
				displayName: 'Details',
				name: 'details',
				type: 'fixedCollection',
				typeOptions: {
					multipleValues: true,
				},
				default: {},
				placeholder: 'Add Detail',
				description:
					'Name and value pairs shown to approvers and passed to the sub-workflow. Reusing a key with different details is blocked.',
				options: [
					{
						name: 'items',
						displayName: 'Detail',
						values: [
							{
								displayName: 'Name',
								name: 'name',
								type: 'string',
								default: '',
								description: 'Detail name, such as amount or customer_email',
							},
							{
								displayName: 'Value',
								name: 'value',
								type: 'string',
								default: '',
								description: 'Detail value',
							},
						],
					},
				],
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Effect',
						name: 'effect',
						type: 'options',
						default: '',
						description: 'Type of side effect this action performs',
						options: [
							{
								name: 'Change',
								value: 'change',
							},
							{
								name: 'Delete',
								value: 'delete',
							},
							{
								name: 'None',
								value: '',
							},
							{
								name: 'Payment',
								value: 'payment',
							},
							{
								name: 'Read',
								value: 'read',
							},
						],
					},
					{
						displayName: 'Longest Run Time (Minutes)',
						name: 'maxRunMinutes',
						type: 'number',
						typeOptions: {
							minValue: 1,
							maxValue: 60,
						},
						default: 15,
						description: 'Maximum minutes the sub-workflow may run before the lease expires',
					},
					{
						displayName: 'Max Steps per Execution',
						name: 'maxSteps',
						type: 'number',
						noDataExpression: true,
						typeOptions: {
							minValue: 1,
						},
						default: 10000,
						description:
							'Maximum LatchGuard steps allowed in one workflow execution, set by the first LatchGuard node, including replayed results',
					},
					{
						displayName: 'Require Approval',
						name: 'requireApproval',
						type: 'boolean',
						default: false,
						description: 'Whether to pause and require human approval before running the action',
					},
					{
						displayName: 'Store Result',
						name: 'storeResult',
						type: 'boolean',
						default: true,
						description:
							'Whether to store the sub-workflow JSON output for replay on duplicate keys',
					},
					{
						displayName: 'Wait for Approval (Minutes)',
						name: 'approvalWaitMinutes',
						type: 'number',
						noDataExpression: true,
						typeOptions: {
							minValue: 0,
							maxValue: 60,
						},
						default: 5,
						description: 'How many minutes to wait for approval before failing the execution',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		if (items.length === 0) {
			return [[]];
		}

		const node = this.getNode();
		// AI Agent 3 runs a tool as an ordinary node: there only the type, "latchGuardTool", tells.
		const isTool =
			node.type.endsWith('Tool') ||
			(typeof this.isToolExecution === 'function' && this.isToolExecution());
		const keepGoing = this.continueOnFail() || isTool;

		const rawExecutionId =
			typeof this.getExecutionId === 'function' ? this.getExecutionId() : undefined;
		const executionId =
			typeof rawExecutionId === 'string' && rawExecutionId.trim().length > 0
				? rawExecutionId.trim()
				: undefined;
		const parentWorkflow = typeof this.getWorkflow === 'function' ? this.getWorkflow() : undefined;
		const parentWorkflowId =
			typeof parentWorkflow?.id === 'string' && parentWorkflow.id.length > 0
				? parentWorkflow.id
				: 'unknown';

		const unpark = (): void => {
			// Design §4: clear waitTill that n8n copies from a paused sub-workflow onto the
			// parent execution; otherwise Retry skips this node and treats every item as succeeded.
			const holder = this as unknown as { runExecutionData?: { waitTill?: Date } };
			if (holder.runExecutionData) {
				holder.runExecutionData.waitTill = undefined;
			}
		};

		let approvalWaitMs = 0;
		let maxSteps = 1;
		const itemKeys: string[] = [];
		const jobs: Array<Job | Outcome> = [];

		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			const itemJson: Json = isPlainObject(item?.json) ? (item.json as Json) : {};
			let key = '';
			try {
				key = readKey(this.getNodeParameter('key', i), executionId);
				itemKeys[i] = key;

				const action = readAction(this.getNodeParameter('action', i));
				const childWorkflowId = readWorkflowId(this.getNodeParameter('workflowId', i));
				const rawOptions: unknown = this.getNodeParameter('options', i, {});
				const options: Json = isPlainObject(rawOptions) ? rawOptions : {};
				// The same for every item: these two fields take no expression. Read in here because an
				// error outside the loop would, with On Error set to continue, pass all items on as done.
				approvalWaitMs =
					readNumber(options, 'approvalWaitMinutes', 'Wait for Approval', 5, 0, 60) * 60_000;
				maxSteps = Math.floor(
					readNumber(options, 'maxSteps', 'Max Steps per Execution', 10_000, 1),
				);
				const rawDetails: unknown = this.getNodeParameter('details', i, {});
				const detailRows =
					isPlainObject(rawDetails) && Array.isArray(rawDetails.items)
						? (rawDetails.items as Array<{ name: string; value: unknown }>)
						: [];
				const details = readDetails(detailRows);

				jobs.push({
					action,
					key,
					details,
					approval: readBoolean(options, 'requireApproval', 'Require Approval', false),
					leaseMs: Math.round(
						readNumber(options, 'maxRunMinutes', 'Longest Run Time', 15, 1, 60) * 60_000,
					),
					effect: readEffect(options.effect),
					storeResult: readBoolean(options, 'storeResult', 'Store Result', true),
					run: () =>
						readChild(
							() => {
								const childItem: INodeExecutionData = {
									json: childInput(itemJson, key, details) as IDataObject,
									pairedItem: { item: 0 },
								};
								if (item?.binary) {
									childItem.binary = item.binary;
								}
								const execOptions =
									executionId && parentWorkflow?.id
										? {
												parentExecution: {
													executionId,
													workflowId: parentWorkflow.id,
													// A child that paused must not wake this execution when it ends later.
													shouldResume: false,
												},
											}
										: undefined;
								return this.executeWorkflow(
									{ id: childWorkflowId },
									[childItem],
									undefined,
									execOptions,
								);
							},
							childWorkflowId,
							unpark,
						),
				});
			} catch (error: unknown) {
				itemKeys[i] = key;
				const message = error instanceof BadInput ? error.message : 'Invalid input for this item.';
				jobs.push(errorOf('BAD_INPUT', message));
			}
		}

		const clock: Clock = {
			now(): number {
				return Date.now();
			},
			stopped: (): boolean => this.getExecutionCancelSignal?.()?.aborted === true,
			async sleep(ms: number): Promise<void> {
				let remaining = ms;
				while (remaining > 0) {
					if (clock.stopped()) {
						return;
					}
					const chunk = Math.min(remaining, SLEEP_CHUNK_MS);
					await sleep(chunk);
					remaining -= chunk;
				}
			},
		};

		let resolvedBaseUrl: string | undefined;
		const http: Http = async (req) => {
			try {
				if (resolvedBaseUrl === undefined) {
					const credentials = (await this.getCredentials('latchGuardApi')) as {
						baseUrl?: unknown;
					};
					const rawBaseUrl =
						typeof credentials?.baseUrl === 'string' && credentials.baseUrl.trim().length > 0
							? credentials.baseUrl.trim()
							: DEFAULT_BASE_URL;
					resolvedBaseUrl = rawBaseUrl.replace(/\/+$/, '');
				}
				const requestOptions: IHttpRequestOptions = {
					method: req.method,
					url: `${resolvedBaseUrl}${req.path}`,
					body: req.body,
					headers: req.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
					json: false,
					returnFullResponse: true,
					ignoreHttpStatusErrors: true,
					disableFollowRedirect: true,
					timeout: HTTP_TIMEOUT_MS,
				};
				const response = (await this.helpers.httpRequestWithAuthentication.call(
					this,
					'latchGuardApi',
					requestOptions,
				)) as { statusCode: number; body: unknown };
				return { status: response.statusCode, body: response.body };
			} catch {
				// Never forward n8n's HTTP error: it can carry the Bearer API key in nested metadata.
				throw new NodeOperationError(node, 'Ledger HTTP request failed');
			}
		};

		const settings: Settings = {
			runId: `n8n:${parentWorkflowId}:${executionId ?? randomUUID()}`,
			approvalWaitMs,
			maxSteps,
			keepGoing,
		};

		const api = createApi(http, clock);
		const outcomes = await runJobs(jobs, api, clock, randomUUID, settings);

		if (!keepGoing) {
			const errors: Array<{ itemIndex: number; outcome: ErrorOutcome }> = [];
			for (let idx = 0; idx < outcomes.length; idx++) {
				const outcome = outcomes[idx];
				if (outcome && outcome.kind === 'error') {
					const jobIndex = jobs.indexOf(outcome);
					errors.push({
						itemIndex: jobIndex !== -1 ? jobIndex : idx,
						outcome,
					});
				}
			}

			if (errors.length > 0) {
				const primary = selectPrimaryError(errors);
				const extraCount = errors.length - 1;
				const suffix =
					extraCount > 0 ? ` (${extraCount} more item${extraCount === 1 ? '' : 's'} failed.)` : '';
				throw new NodeOperationError(node, primary.outcome.message, {
					description: `${primary.outcome.description}${suffix}`,
					itemIndex: primary.itemIndex,
				});
			}
		}

		const output: INodeExecutionData[] = [];
		for (let i = 0; i < outcomes.length; i++) {
			const outcome = outcomes[i];
			if (!outcome) {
				continue;
			}
			const key = itemKeys[i] ?? '';

			if (outcome.kind === 'error') {
				output.push(buildErrorOutput(node, outcome, key, i, isTool));
				continue;
			}

			const latchguardMeta: IDataObject = {
				key,
				actionId: outcome.actionId,
				replayed: outcome.replayed,
				recorded: outcome.recorded,
			};
			if (outcome.replayed && !outcome.resultStored) {
				latchguardMeta.resultStored = false;
			}

			if (outcome.items.length === 0) {
				output.push({
					json: { latchguard: { ...latchguardMeta } },
					pairedItem: { item: i },
				});
			} else {
				for (const childItem of outcome.items) {
					output.push({
						json: {
							...(childItem as IDataObject),
							latchguard: { ...latchguardMeta },
						},
						pairedItem: { item: i },
					});
				}
			}
		}

		return [output];
	}
}
