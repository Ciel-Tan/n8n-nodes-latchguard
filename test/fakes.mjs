export function fakeClock(options = {}) {
	let time = options.start ?? 0;
	let isStopped = options.stopped ?? false;
	const sleeps = [];

	const clock = {
		now() {
			return time;
		},
		async sleep(ms) {
			sleeps.push(ms);
			time += ms;
			if (options.onSleep) {
				await options.onSleep(ms, clock);
			}
		},
		stopped() {
			return isStopped;
		},
		stop() {
			isStopped = true;
		},
		advance(ms) {
			time += ms;
		},
		sleeps,
	};

	return clock;
}

export function fakeHttp(scriptOrHandler) {
	const requests = [];
	const queue = Array.isArray(scriptOrHandler) ? [...scriptOrHandler] : null;
	let index = 0;

	async function http(request) {
		const recorded = { ...request };
		requests.push(recorded);
		const callIndex = index++;

		if (typeof scriptOrHandler === 'function') {
			return await scriptOrHandler(recorded, callIndex);
		}

		if (queue.length === 0) {
			throw new Error(
				`fakeHttp: unexpected request #${callIndex + 1} (${request.method} ${request.path})`,
			);
		}

		const next = queue.shift();
		if (typeof next === 'function') {
			return await next(recorded, callIndex);
		}
		if (next instanceof Error) {
			throw next;
		}
		return next;
	}

	http.requests = requests;
	Object.defineProperty(http, 'remaining', {
		get() {
			return queue ? queue.length : 0;
		},
	});

	return http;
}

export function fakeApi(script = {}) {
	const reserves = [];
	const decisions = [];
	const commits = [];
	const fails = [];
	const calls = [];

	const queues = {
		reserve: Array.isArray(script.reserve) ? [...script.reserve] : null,
		decision: Array.isArray(script.decision) ? [...script.decision] : null,
		commit: Array.isArray(script.commit) ? [...script.commit] : null,
		fail: Array.isArray(script.fail) ? [...script.fail] : null,
	};

	async function nextFrom(name, arg) {
		const handler = script[name];
		if (typeof handler === 'function') {
			return await handler(arg);
		}
		const queue = queues[name];
		if (queue) {
			if (queue.length === 0) {
				throw new Error(`fakeApi: unexpected ${name} call #${calls.length}`);
			}
			const item = queue.shift();
			return typeof item === 'function' ? await item(arg) : item;
		}
		if (name === 'commit' || name === 'fail') {
			return true;
		}
		throw new Error(`fakeApi: no handler configured for ${name}`);
	}

	return {
		reserves,
		decisions,
		commits,
		fails,
		calls,
		async reserve(body) {
			reserves.push(body);
			calls.push({ method: 'reserve', body });
			return await nextFrom('reserve', body);
		},
		async decision(actionId) {
			decisions.push(actionId);
			calls.push({ method: 'decision', actionId });
			return await nextFrom('decision', actionId);
		},
		async commit(actionId, items) {
			commits.push({ actionId, items });
			calls.push({ method: 'commit', actionId, items });
			return await nextFrom('commit', { actionId, items });
		},
		async fail(actionId, outcome) {
			fails.push({ actionId, outcome });
			calls.push({ method: 'fail', actionId, outcome });
			return await nextFrom('fail', { actionId, outcome });
		},
	};
}
