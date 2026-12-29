import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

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
						typeOptions: {
							minValue: 1,
						},
						default: 10000,
						description:
							'Maximum LatchGuard steps allowed in one workflow execution, set by the first LatchGuard node',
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
		return [this.getInputData()];
	}
}
