// D2 LLM seam — OpenAI-compatible SSE streaming adapter.
// Emits normalized deltas, raw JSON tool-arg strings, and usage before finish.
import {LlmError} from './adapter.mjs';

export function createOpenAiAdapter({apiKey, baseUrl = 'https://api.openai.com/v1', model = 'gpt-4o-mini'} = {}) {
	const endpoint = `${baseUrl.replace(/\/$/, '')}/chat/completions`;

	return {
		name: 'openai',
		async *stream(request, {signal} = {}) {
			if (!apiKey) {
				throw new LlmError('AUTH_FAILED', 'missing API key for openai provider', {status: 401});
			}

			const body = {
				model: request.model ?? model,
				messages: request.messages.map(m => {
					if (m.role === 'tool') {
						return {role: 'tool', tool_call_id: m.tool_call_id, content: m.content};
					}

					if (m.role === 'assistant' && m.tool_calls?.length) {
						return {
							role: 'assistant',
							content: m.content || null,
							tool_calls: m.tool_calls.map(tc => ({
								id: tc.id,
								type: 'function',
								function: {name: tc.name, arguments: tc.rawArgs ?? JSON.stringify(tc.args ?? {})},
							})),
						};
					}

					return {role: m.role, content: m.content};
				}),
				...(request.tools?.length
					? {
						tools: request.tools.map(t => ({
							type: 'function',
							function: {name: t.name, description: t.description, parameters: t.schema},
						})),
					}
					: {}),
				stream: true,
				stream_options: {include_usage: true},
				temperature: request.temperature ?? 0,
			};

			let res;
			try {
				res = await fetch(endpoint, {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						authorization: `Bearer ${apiKey}`,
					},
					body: JSON.stringify(body),
					signal,
				});
			} catch (error) {
				if (signal?.aborted || error.name === 'AbortError') {
					throw new LlmError('ABORTED', 'LLM fetch aborted');
				}

				throw new LlmError('NETWORK_ERROR', error.message, {retryable: true});
			}

			if (!res.ok) {
				const errText = await res.text().catch(() => '');
				if (res.status === 401 || res.status === 403) {
					throw new LlmError('AUTH_FAILED', `auth error ${res.status}: ${errText}`, {status: res.status});
				}

				if (res.status === 400 && /context_length|maximum context|too many tokens/i.test(errText)) {
					throw new LlmError('CONTEXT_OVERFLOW', errText, {status: res.status});
				}

				throw new LlmError('HTTP_ERROR', `HTTP ${res.status}: ${errText}`, {
					status: res.status,
					retryable: res.status === 429 || res.status >= 500,
				});
			}

			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = '';
			const started = new Set();

			while (true) {
				const {done, value} = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, {stream: true});
				const lines = buffer.split('\n');
				buffer = lines.pop() ?? '';

				for (const rawLine of lines) {
					const line = rawLine.trim();
					if (!line.startsWith('data:')) continue;
					const data = line.slice(5).trim();
					if (data === '[DONE]') {
						yield {type: 'finish', reason: 'stop'};
						return;
					}

					const chunk = JSON.parse(data);
					if (chunk.usage) {
						yield {
							type: 'usage',
							input_tokens: chunk.usage.prompt_tokens ?? 0,
							output_tokens: chunk.usage.completion_tokens ?? 0,
							cached_input_tokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
						};
					}

					const choice = chunk.choices?.[0];
					if (!choice) continue;
					const delta = choice.delta ?? {};
					if (delta.content) yield {type: 'text_delta', text: delta.content};
					for (const tc of delta.tool_calls ?? []) {
						const idx = tc.index ?? 0;
						if (!started.has(idx) && tc.id) {
							started.add(idx);
							yield {
								type: 'tool_use_start',
								index: idx,
								id: tc.id,
								name: tc.function?.name,
								rawArgs: tc.function?.arguments ?? '',
							};
						} else if (tc.function?.arguments) {
							yield {type: 'tool_use_delta', index: idx, argsDelta: tc.function.arguments};
						}
					}
				}
			}

			yield {type: 'finish', reason: 'stop'};
		},
	};
}
