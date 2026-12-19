// D1 — Versioned projection from the append-only session log.
// deriveMessages(events) starts from the latest compaction snapshot (the one lossy
// boundary, which duplicates payload so replay stays exact) and folds forward.
import {canonicalJson, fingerprint} from './canonical.mjs';

export const DERIVE_VERSION = '1';

export function deriveMessages(events, {upToSeq = Number.POSITIVE_INFINITY} = {}) {
	const slice = events.filter(e => (e.seq ?? 0) <= upToSeq);
	let startIndex = 0;
	let messages = [];
	let systemPrompt = null;

	// If a compaction event exists, resume from its payload snapshot (D1 invariant).
	for (let i = slice.length - 1; i >= 0; i--) {
		if (slice[i].type === 'compaction' && slice[i].payload?.postMessages) {
			messages = structuredClone(slice[i].payload.postMessages);
			systemPrompt = slice[i].payload.systemPrompt ?? null;
			startIndex = i + 1;
			break;
		}
	}

	for (let i = startIndex; i < slice.length; i++) {
		const e = slice[i];
		const p = e.payload ?? {};
		switch (e.type) {
			case 'system_prompt': {
				systemPrompt = p.content ?? '';
				if (!messages.some(m => m.role === 'system')) {
					messages.unshift({role: 'system', content: systemPrompt});
				}

				break;
			}

			case 'user_input': {
				messages.push({role: 'user', content: p.content ?? ''});
				break;
			}

			case 'context_delta': {
				messages.push({role: 'user', content: p.content ?? '', delta: true});
				break;
			}

			case 'assistant_turn': {
				messages.push({
					role: 'assistant',
					content: p.content ?? '',
					...(p.tool_calls?.length ? {tool_calls: p.tool_calls} : {}),
				});
				break;
			}

			case 'tool_result': {
				messages.push({
					role: 'tool',
					tool_call_id: p.tool_call_id,
					tool: p.tool,
					content: p.ok ? canonicalJson(p.result ?? null) : canonicalJson({error: p.error}),
				});
				break;
			}

			default:
				break;
		}
	}

	if (systemPrompt !== null && messages[0]?.role !== 'system') {
		messages.unshift({role: 'system', content: systemPrompt});
	}

	return messages;
}

export function deriveState(events, {upToSeq = Number.POSITIVE_INFINITY} = {}) {
	const slice = events.filter(e => (e.seq ?? 0) <= upToSeq);
	const state = {
		grants: {},
		denials: [],
		mutations: [],
		usage: {inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, requests: 0},
		compactions: 0,
		sideEffects: 0,
		status: 'open',
		reason: null,
	};

	for (const e of slice) {
		const p = e.payload ?? {};
		switch (e.type) {
			case 'grant': {
				if (p.scope === 'session_tool') state.grants[`tool:${p.tool}`] = true;
				if (p.scope === 'session_path') state.grants[`path:${p.value}`] = true;
				break;
			}

			case 'approval_denied': {
				state.denials.push({tool: p.tool, tool_call_id: p.tool_call_id, reason: p.reason, ts: e.ts});
				break;
			}

			case 'tool_result': {
				if (p.ok && ['fs_write', 'process_exec', 'pluginval_validate', 'pluginval_run_tests'].includes(p.tool)) {
					state.sideEffects++;
				}

				if (p.ok && p.tool === 'fs_write' && p.result?.path) {
					state.mutations.push(p.result.path);
				}

				break;
			}

			case 'llm_usage': {
				state.usage.requests++;
				state.usage.inputTokens += p.input_tokens ?? 0;
				state.usage.outputTokens += p.output_tokens ?? 0;
				state.usage.cachedInputTokens += p.cached_input_tokens ?? 0;
				break;
			}

			case 'compaction': {
				state.compactions++;
				break;
			}

			case 'run_finished': {
				state.status = p.ok ? 'completed' : 'failed';
				state.reason = p.reason ?? null;
				break;
			}

			case 'run_aborted': {
				state.status = 'aborted';
				state.reason = p.reason ?? null;
				break;
			}

			default:
				break;
		}
	}

	return state;
}

// Replay validator (D1 invariant): verify every recorded llm_request payload fingerprint,
// tool_result fingerprint, and compaction pre/post snapshot hash.
export function validateReplay(events, {deriveFn = deriveMessages} = {}) {
	const issues = [];
	const header = events[0];
	if (header?.type === 'session_header' && header.payload?.deriveVersion !== DERIVE_VERSION) {
		issues.push(`derive-version mismatch: log=${header.payload?.deriveVersion} code=${DERIVE_VERSION}`);
	}

	for (const e of events) {
		const p = e.payload ?? {};
		if (e.type === 'tool_result' && p.fingerprint) {
			const expected = fingerprint(p.ok ? (p.result ?? null) : (p.error ?? null));
			if (expected !== p.fingerprint) {
				issues.push(`tool_result fingerprint mismatch at seq ${e.seq} (${p.tool_call_id})`);
			}
		}

		if (e.type === 'llm_request' && p.payloadFingerprint) {
			const derived = deriveFn(events, {upToSeq: e.seq - 1});
			const actual = fingerprint({messages: derived, tools: p.tools ?? []});
			if (actual !== p.payloadFingerprint) {
				issues.push(`llm_request derive mismatch at seq ${e.seq} (step=${p.step})`);
			}
		}

		if (e.type === 'compaction') {
			if (p.postHash && p.postMessages) {
				const actualPost = fingerprint(p.postMessages);
				if (actualPost !== p.postHash) {
					issues.push(`compaction postHash mismatch at seq ${e.seq}`);
				}
			}
		}
	}

	return issues;
}
