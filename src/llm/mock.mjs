// D2/K3 — Deterministic scripted mock streaming adapter for CI & failure injection.
import {LlmError} from './adapter.mjs';

export function createMockAdapter(steps = []) {
	let cursor = 0;

	return {
		name: 'mock',
		async *stream(_request, {signal} = {}) {
			if (signal?.aborted) throw new LlmError('ABORTED', 'mock aborted');
			const step = steps[cursor++] ?? {text: 'Done.', usage: {input_tokens: 10, output_tokens: 2, cached_input_tokens: 0}};

			if (step.throwError) {
				if (step.throwError.emitPartialToolFirst) {
					yield {type: 'tool_use_start', index: 0, id: 'call_partial', name: 'fs_read', rawArgs: '{"path":'};
				}

				throw new LlmError(
					step.throwError.code ?? 'HTTP_ERROR',
					step.throwError.message ?? 'injected mock error',
					{
						status: step.throwError.status ?? null,
						retryable: step.throwError.retryable ?? false,
						emittedToolUse: Boolean(step.throwError.emitPartialToolFirst),
					},
				);
			}

			if (step.text) {
				for (const chunk of step.text.match(/.{1,16}/gs) ?? [step.text]) {
					yield {type: 'text_delta', text: chunk};
				}
			}

			for (const [idx, call] of (step.toolCalls ?? []).entries()) {
				const raw = typeof call.rawArgs === 'string' ? call.rawArgs : JSON.stringify(call.args ?? {});
				const mid = Math.ceil(raw.length / 2);
				yield {type: 'tool_use_start', index: idx, id: call.id, name: call.name, rawArgs: raw.slice(0, mid)};
				if (raw.slice(mid)) {
					yield {type: 'tool_use_delta', index: idx, argsDelta: raw.slice(mid)};
				}
			}

			yield {
				type: 'usage',
				input_tokens: step.usage?.input_tokens ?? 100,
				output_tokens: step.usage?.output_tokens ?? 20,
				cached_input_tokens: step.usage?.cached_input_tokens ?? 0,
			};
			yield {type: 'finish', reason: step.toolCalls?.length ? 'tool_calls' : 'stop'};
		},
	};
}
