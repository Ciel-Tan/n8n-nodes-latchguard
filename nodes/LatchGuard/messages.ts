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

const UNREPORTED =
	'LatchGuard did not receive this report, so the Key stays held. Once it appears under Needs you in LatchGuard, answer that it did not happen, then retry this workflow.';

const MESSAGES: Readonly<Record<string, MessageTemplate>> = {
	ERR_UNAUTHORIZED: {
		message: 'LatchGuard rejected the API key.',
		description: 'Check the API key in your LatchGuard API credentials and retry this workflow.',
	},
	ERR_FORBIDDEN: {
		message: 'This API key does not have permission for this request.',
		description:
			'Check the project permissions for your LatchGuard API key and retry this workflow.',
	},
	ERR_VALIDATION: {
		message: 'LatchGuard rejected the request parameters.',
		description:
			'Check Action Name, Key, Details, and Options on this node, then retry this workflow.',
	},
	ERR_REQUEST_IN_FLIGHT: {
		message: 'Another execution is currently running this Key.',
		description: 'Wait for the active execution to finish, then retry this workflow.',
	},
	ERR_IDEMPOTENCY_CONFLICT: {
		message: 'This Key was already used with different Details.',
		description:
			'The sub-workflow was not run. Send the same Details each time for one Key, and leave out values that change between attempts.',
	},
	ERR_LOOP_DETECTED: {
		message: 'LatchGuard stopped this execution as a loop.',
		description:
			'One action was called too many times, or the execution passed Max Steps per Execution. Check the workflow for a loop, turn off Retry On Fail on this node, and raise Max Steps for a large batch.',
	},
	ERR_BUDGET_EXCEEDED: {
		message: 'The LatchGuard budget limit was reached.',
		description:
			'Increase the budget or wait for it to reset in LatchGuard, then retry this workflow.',
	},
	ERR_QUOTA_EXCEEDED: {
		message: 'The LatchGuard action quota was reached.',
		description:
			'Wait for your quota to reset or upgrade your plan in LatchGuard, then retry this workflow.',
	},
	ERR_POLICY_DENIED: {
		message: 'A LatchGuard policy denied this action.',
		description: 'Review the policy rules for this Action Name in LatchGuard before retrying.',
	},
	ERR_ACTION_REJECTED: {
		message: 'This action was rejected or its approval request expired.',
		description:
			'The sub-workflow was not run, and this Key stays closed until LatchGuard forgets it. If the decision changes, a person can start the action again with a new Key.',
	},
	ERR_APPROVAL_UNAVAILABLE: {
		message: 'LatchGuard could not open an approval request.',
		description:
			'The sub-workflow was not run. The approvals of this month may be used up: check your plan in LatchGuard, then retry this workflow.',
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
		description:
			'Verify your LatchGuard credentials and server configuration, then retry this workflow.',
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
			'The sub-workflow was not run. Check that this node has its LatchGuard API credential and that n8n can reach LatchGuard, then retry this workflow.',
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
	NOT_PERFORMED_UNREPORTED: {
		message: 'The sub-workflow reported that the action was not performed.',
		description: UNREPORTED,
	},
	NOT_STARTED_UNREPORTED: {
		message: 'n8n could not start the selected sub-workflow.',
		description: UNREPORTED,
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
		description:
			'Fix the Action Name, Key, Workflow, Details, or Options for this item and run the workflow again.',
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
				? `Approve this request in LatchGuard, then click Retry on this workflow. ${trimmed}`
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
			message:
				trimmed && trimmed !== code ? `LatchGuard rejected the request: ${trimmed}` : base.message,
			description: base.description,
		};
	}

	// The ledger names the limit or rule that was hit, which one code can have several of.
	const reason = trimmed && trimmed !== code ? ` LatchGuard said: "${trimmed}".` : '';
	const known = MESSAGES[code];
	if (known) {
		return {
			kind: 'error',
			code,
			message: known.message,
			description: `${known.description}${reason}`,
		};
	}

	return {
		kind: 'error',
		code,
		message: `LatchGuard returned an unexpected error (${code}).`,
		description: `The sub-workflow was not run for this item. Check error code ${code} in LatchGuard and retry this workflow.${reason}`,
	};
}
