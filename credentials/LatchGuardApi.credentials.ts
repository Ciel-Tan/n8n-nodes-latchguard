import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

export class LatchGuardApi implements ICredentialType {
	name = 'latchGuardApi';

	displayName = 'LatchGuard API';

	icon: Icon = {
		light: 'file:../nodes/LatchGuard/latchguard.svg',
		dark: 'file:../nodes/LatchGuard/latchguard.dark.svg',
	};

	documentationUrl = 'https://github.com/Ciel-Tan/n8n-nodes-latchguard#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'hidden',
			default: 'https://latchguard-api.appswharf.com',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/v1/actions/risky',
		},
	};
}
