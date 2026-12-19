// D2 LLM seam — normalized streaming collector & typed LLM errors (E1).
// Returns normalized deltas, raw JSON tool-arg strings, and usage before finish.
export class LlmError extends Error {
	constructor(code, message, {status = null, retryable = false, emittedToolUse = false} = {}) {
		super(message);
		this.code = code;
		this.status = status;
		this.retryable = retryable;
		this.emittedToolUse = emittedToolUse;
	}
}

export async function collectStream(stream, {onDelta = () => {}, signal} = {}) {
	let text = '';
	let emittedToolUse = false;
	const calls = new Map(); // index -> {id, name, rawArgs}
	const usage = {input_tokens: 0, output_tokens: 0, cached_input_tokens: 0};
	let finishReason = null;

	for await (const delta of stream) {
		if (signal?.aborted) {
			throw new LlmError('ABORTED', 'LLM stream aborted', {emittedToolUse});
		}

		onDelta(delta);
		switch (delta.type) {
			case 'text_delta':
				text += delta.text ?? '';
				break;
			case 'tool_use_start':
				emittedToolUse = true;
				calls.set(delta.index ?? calls.size, {
					id: delta.id,
					name: delta.name,
					rawArgs: delta.rawArgs ?? '',
				});
				break;
			case 'tool_use_delta': {
				emittedToolUse = true;
				const entry = calls.get(delta.index);
				if (entry) entry.rawArgs += delta.argsDelta ?? '';
				break;
			}

			case 'usage':
				usage.input_tokens = delta.input_tokens ?? usage.input_tokens;
				usage.output_tokens = delta.output_tokens ?? usage.output_tokens;
				usage.cached_input_tokens = delta.cached_input_tokens ?? usage.cached_input_tokens;
				break;
			case 'finish':
				finishReason = delta.reason ?? 'stop';
				break;
			default:
				break;
		}
	}

	const toolCalls = [...calls.values()].map(c => ({
		id: c.id,
		name: c.name,
		rawArgs: c.rawArgs,
	}));

	return {text, toolCalls, usage, finishReason, emittedToolUse};
}
