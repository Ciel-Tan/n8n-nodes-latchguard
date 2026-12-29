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
