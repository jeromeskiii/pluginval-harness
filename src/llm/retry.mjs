// E1 — Transport retry (LLM seam only). Retries 429, 5xx, and stream drops BEFORE
// any tool_use block is emitted, using capped attempts with jittered backoff.
// Never retries auth errors, context overflow, or mid-tool stream drops.
import {LlmError, collectStream} from './adapter.mjs';

export function isTransportRetryable(error) {
	if (error?.emittedToolUse) return false;
	if (error?.code === 'ABORTED' || error?.code === 'AUTH_FAILED' || error?.code === 'CONTEXT_OVERFLOW') {
		return false;
	}

	if (error?.status === 429 || (error?.status >= 500 && error?.status <= 599)) return true;
	return Boolean(error?.retryable);
}

const wait = (ms, signal) => new Promise((resolve, reject) => {
	if (signal?.aborted) return reject(new LlmError('ABORTED', 'retry wait aborted'));
	const timer = setTimeout(() => {
		signal?.removeEventListener('abort', onAbort);
		resolve();
	}, ms);
	const onAbort = () => {
		clearTimeout(timer);
		reject(new LlmError('ABORTED', 'retry wait aborted'));
	};

	signal?.addEventListener('abort', onAbort, {once: true});
});

export function withTransportRetry(adapter, {maxAttempts = 3, baseDelayMs = 150, onRetry = () => {}, jitterFn = Math.random} = {}) {
	return {
		name: adapter.name,
		async complete(request, {signal, onDelta} = {}) {
			let lastError;
			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				if (signal?.aborted) throw new LlmError('ABORTED', 'LLM call aborted');
				let emittedToolUse = false;
				try {
					return await collectStream(adapter.stream(request, {signal}), {
						signal,
						onDelta: d => {
							if (d.type === 'tool_use_start' || d.type === 'tool_use_delta') emittedToolUse = true;
							onDelta?.(d);
						},
					});
				} catch (error) {
					const wrapped = error instanceof LlmError
						? error
						: new LlmError('TRANSPORT_ERROR', error.message, {retryable: true, emittedToolUse});
					if (emittedToolUse) wrapped.emittedToolUse = true;
					lastError = wrapped;

					if (wrapped.emittedToolUse) {
						throw new LlmError('MID_TOOL_DROP', `stream dropped after tool_use: ${wrapped.message}`, {
							emittedToolUse: true,
							retryable: false,
						});
					}

					if (!isTransportRetryable(wrapped) || attempt >= maxAttempts) {
						throw wrapped;
					}

					const delayMs = Math.round(baseDelayMs * 2 ** (attempt - 1) * (0.5 + jitterFn() * 0.5));
					await onRetry({attempt, maxAttempts, delayMs, code: wrapped.code, status: wrapped.status, message: wrapped.message});
					await wait(delayMs, signal);
				}
			}

			throw lastError;
		},
	};
}
