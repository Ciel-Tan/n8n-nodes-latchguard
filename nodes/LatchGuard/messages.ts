export type ErrorOutcome = {
	kind: 'error';
	code: string;
	message: string;
	description: string;
};

type MessageTemplate = {
	message: string;
	description: string;
};

const MESSAGES: Readonly<Record<string, MessageTemplate>> = {
	ERR_UNAUTHORIZED: {
		message: 'LatchGuard rejected the API key.',
		description: 'Check the API key in your LatchGuard API credentials and retry this workflow.',
	},
	ERR_FORBIDDEN: {
		message: 'This API key does not have permission for this request.',
		description: 'Check the project permissions for your LatchGuard API key and retry this workflow.',
	},
	ERR_VALIDATION: {
		message: 'LatchGuard rejected the request parameters.',
		description: 'Check Action Name, Key, Details, and Options on this node, then retry this workflow.',
	},
	ERR_REQUEST_IN_FLIGHT: {
		message: 'Another execution is currently running this Key.',
		description: 'Wait for the active execution to finish, then retry this workflow.',
	},
	ERR_IDEMPOTENCY_CONFLICT: {
		message: 'This Key was already used with different Details.',
		description:
			'Keep the exact same Details when retrying an existing Key, or use a new Key for a different action.',
	},
	ERR_LOOP_DETECTED: {
		message: 'The same action was called too many times in one execution.',
		description:
			'LatchGuard stopped this run to prevent a loop. Turn off Retry On Fail on this node and check your workflow logic.',
	},
	ERR_BUDGET_EXCEEDED: {
		message: 'The LatchGuard budget limit was reached.',
		description: 'Increase the budget or wait for it to reset in LatchGuard, then retry this workflow.',
	},
	ERR_QUOTA_EXCEEDED: {
		message: 'The LatchGuard action quota was reached.',
		description: 'Wait for your quota to reset or upgrade your plan in LatchGuard, then retry this workflow.',
	},
	ERR_POLICY_DENIED: {
		message: 'A LatchGuard policy denied this action.',
		description: 'Review the policy rules for this Action Name in LatchGuard before retrying.',
	},
	ERR_ACTION_REJECTED: {
		message: 'This action was rejected or its approval request expired.',
		description:
			'This Key remains held until the ledger forgets it. To run the action again, you must use a new Key.',
	},
	ERR_APPROVAL_UNAVAILABLE: {
		message: 'Approval is required, but approval is not available for this project.',
		description:
			'Enable or configure approvals in LatchGuard, or turn off Require Approval if not needed, then retry this workflow.',
	},
	ERR_RUN_STOPPED: {
		message: 'LatchGuard stopped this run.',
		description: 'Review the run status in LatchGuard before starting a new execution.',
	},
	ERR_OUTCOME_UNKNOWN: {
		message: 'A previous attempt with this Key ended with an unknown outcome.',
		description:
			'This Key is held to prevent running the action twice. Confirm whether it happened under Needs you in LatchGuard, then retry this workflow.',
	},
	ERR_NOT_FOUND: {
		message: 'LatchGuard could not find the requested resource.',
		description: 'Verify your LatchGuard credentials and server configuration, then retry this workflow.',
	},
	ERR_PLAN_LIMIT: {
		message: 'This request exceeds a limit on your LatchGuard plan.',
		description: 'Review your plan limits in LatchGuard and retry this workflow.',
	},
	ERR_RATE_LIMITED: {
		message: 'LatchGuard rate-limited requests from this workflow.',
		description: 'Wait a moment and retry this workflow.',
	},
	ERR_INTERNAL: {
		message: 'LatchGuard encountered an internal error.',
		description: 'The sub-workflow was not run. Retry this workflow in a moment.',
	},
	UNAVAILABLE: {
		message: 'Could not reach LatchGuard or received an invalid response.',
		description:
			'The sub-workflow was not run. Check your LatchGuard connection and service status, then retry this workflow.',
	},
	IN_FLIGHT: {
		message: 'Another execution is still running this Key.',
		description:
			'Waited 30 seconds for the in-flight execution to finish. Wait for it to complete, then retry this workflow to reuse its result.',
	},
	APPROVAL_PENDING: {
		message: 'This action is still waiting for approval.',
		description:
			'Approve this request in LatchGuard, then click Retry on this workflow. Approval requests expire if not answered in time.',
	},
	STOPPED: {
		message: 'Execution was stopped before this item completed.',
		description: 'No unstarted action was run. Retry this workflow when you are ready.',
	},
	NOT_PERFORMED: {
		message: 'The sub-workflow reported that the action was not performed.',
		description:
			'LatchGuard released this Key as not performed. Fix the issue and retry with the same Key and Details.',
	},
	NOT_STARTED: {
		message: 'n8n could not start the selected sub-workflow.',
		description:
			'LatchGuard released this Key as not performed. Check that the sub-workflow exists and is published, then retry this workflow.',
	},
	PAUSED: {
		message: 'The sub-workflow paused before completing.',
		description:
			'A guarded sub-workflow must run to completion in one go without Wait, Form, or approval pauses. The action may have already happened, so confirm it under Needs you in LatchGuard, remove the pause, and Retry this workflow, not the sub-workflow.',
	},
	WORKFLOW_FAILED: {
		message: 'The sub-workflow failed.',
		description:
			'The action may have already happened, so this Key is held. Answer whether it happened under Needs you in LatchGuard, then Retry this workflow, not the sub-workflow: retrying the sub-workflow runs the action again without LatchGuard.',
	},
	BAD_INPUT: {
		message: 'Invalid input for this item.',
		description: 'Fix the Action Name, Key, Workflow, or Details for this item and run the workflow again.',
	},
};

export function errorOf(code: string, detail?: string): ErrorOutcome {
	const trimmed = typeof detail === 'string' ? detail.trim() : '';

	if (code === 'WORKFLOW_FAILED') {
		const base = MESSAGES.WORKFLOW_FAILED;
		return {
			kind: 'error',
			code,
			message: trimmed ? `The sub-workflow failed: ${trimmed}` : base.message,
			description: base.description,
		};
	}

	if (code === 'APPROVAL_PENDING') {
		const base = MESSAGES.APPROVAL_PENDING;
		return {
			kind: 'error',
			code,
			message: base.message,
			description: trimmed
				? `Approve this request in LatchGuard, then click Retry on this workflow. ${trimmed} Approval requests expire if not answered in time.`
				: base.description,
		};
	}

	if (code === 'BAD_INPUT') {
		const base = MESSAGES.BAD_INPUT;
		return {
			kind: 'error',
			code,
			message: trimmed || base.message,
			description: base.description,
		};
	}

	if (code === 'ERR_VALIDATION') {
		const base = MESSAGES.ERR_VALIDATION;
		return {
			kind: 'error',
			code,
			message: trimmed && trimmed !== code ? `LatchGuard rejected the request: ${trimmed}` : base.message,
			description: base.description,
		};
	}

	const known = MESSAGES[code];
	if (known) {
		return {
			kind: 'error',
			code,
			message: known.message,
			description: known.description,
		};
	}

	return {
		kind: 'error',
		code,
		message: `LatchGuard returned an unexpected error (${code}).`,
		description: `The sub-workflow was not run for this item. Check error code ${code} in LatchGuard and retry this workflow.`,
	};
}
