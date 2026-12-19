// K3 — Record/replay LLM adapter (pure stream adapter; fixture file I/O goes
// through the FS seam in runtime). Verifies promptTemplateVersion and request
// payload hash on replay so a drifted template or message derivation fails loudly.
import {fingerprint} from '../session/canonical.mjs';
import {PROMPT_TEMPLATE_VERSION} from '../session/log.mjs';
import {LlmError} from './adapter.mjs';

export function createReplayAdapter(records = [], {templateVersion = PROMPT_TEMPLATE_VERSION, strict = true} = {}) {
	let idx = 0;

	return {
		name: 'replay',
		async *stream(request, {signal} = {}) {
			if (signal?.aborted) throw new LlmError('ABORTED', 'replay aborted');
			const record = records[idx++];
			if (!record) {
				throw new LlmError('REPLAY_EXHAUSTED', `no fixture record for step ${idx}`);
			}

			if (record.promptTemplateVersion && record.promptTemplateVersion !== templateVersion) {
				throw new LlmError(
					'REPLAY_TEMPLATE_MISMATCH',
					`fixture template ${record.promptTemplateVersion} != current ${templateVersion}`,
				);
			}

			const actualHash = fingerprint({messages: request.messages, tools: request.tools ?? []});
			if (strict && record.requestHash && record.requestHash !== actualHash) {
				throw new LlmError(
					'REPLAY_HAPV_MISMATCH',
					`step ${idx} request hash ${actualHash.slice(0, 12)} != fixture ${record.requestHash.slice(0, 12)}`,
				);
			}

			if (record.text) {
				yield {type: 'text_delta', text: record.text};
			}

			for (const [i, tc] of (record.toolCalls ?? []).entries()) {
				yield {type: 'tool_use_start', index: i, id: tc.id, name: tc.name, rawArgs: tc.rawArgs};
			}

			yield {
				type: 'usage',
				input_tokens: record.usage?.input_tokens ?? 0,
				output_tokens: record.usage?.output_tokens ?? 0,
				cached_input_tokens: record.usage?.cached_input_tokens ?? 0,
			};
			yield {type: 'finish', reason: record.finishReason ?? 'stop'};
		},
	};
}
