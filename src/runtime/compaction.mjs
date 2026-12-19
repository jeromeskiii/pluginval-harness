// P2 — Context management and compaction subsystem.
// Compacts only at turn boundaries (or once on E1 overflow), keeps recent turns verbatim,
// never splits open tool_use/tool_result pairs, preserves pinned files, and logs a
// compaction event carrying the postMessages snapshot + pre/post hashes (D1 invariant).
import {fingerprint} from '../session/canonical.mjs';

export function estimateTokens(messages, tools = []) {
	const chars = JSON.stringify(messages).length + JSON.stringify(tools).length;
	return Math.ceil(chars / 4);
}

export function hasOpenToolPair(messages) {
	const results = new Set(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id));
	for (const m of messages) {
		if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
			for (const tc of m.tool_calls) {
				if (!results.has(tc.id)) return true;
			}
		}
	}

	return false;
}

export function shouldCompact(messages, tools, config, {force = false} = {}) {
	if (hasOpenToolPair(messages)) return false; // never compact across a pending call (P2)
	if (force) return messages.length > 2;
	const budget = Math.max(1024, (config.contextWindowTokens ?? 128_000) - (config.compactionMarginTokens ?? 16_000));
	return estimateTokens(messages, tools) >= budget;
}

export async function runCompaction({messages, systemPrompt, pinnedFiles = [], config, emit, summarizer}) {
	const preHash = fingerprint(messages);
	const keepRecent = Math.max(1, config.recentTurnsVerbatim ?? 4);
	const systemMsg = messages[0]?.role === 'system' ? messages[0] : (systemPrompt ? {role: 'system', content: systemPrompt} : null);
	const body = systemMsg && messages[0]?.role === 'system' ? messages.slice(1) : [...messages];

	// Group into atomic units so assistant tool_calls + corresponding tool_results never split.
	const units = [];
	for (let i = 0; i < body.length;) {
		const msg = body[i];
		if (msg.role === 'assistant' && msg.tool_calls?.length) {
			const group = [msg];
			i++;
			while (i < body.length && body[i].role === 'tool') {
				group.push(body[i++]);
			}

			units.push(group);
		} else {
			units.push([msg]);
			i++;
		}
	}

	const splitAt = Math.max(0, units.length - keepRecent);
	const dropped = units.slice(0, splitAt).flat();
	const retained = units.slice(splitAt).flat();

	if (dropped.length === 0) {
		return {compacted: false, messages};
	}

	const summaryText = summarizer
		? await summarizer(dropped)
		: `Compacted ${dropped.length} earlier messages: ${dropped.map(m => `${m.role}:${String(m.content ?? '').slice(0, 60)}`).join(' | ')}`;

	const pinnedBlock = pinnedFiles.length > 0
		? `\nPinned files:\n${pinnedFiles.map(p => `- ${p.path}: ${p.summary ?? `${p.bytes ?? 0} bytes`}`).join('\n')}`
		: '';

	const summaryMessage = {
		role: 'user',
		content: `[COMPACTION SUMMARY]\n${summaryText}${pinnedBlock}`,
	};

	const postMessages = [
		...(systemMsg ? [systemMsg] : []),
		summaryMessage,
		...retained,
	];

	const postHash = fingerprint(postMessages);
	await emit('compaction', {
		preHash,
		postHash,
		droppedCount: dropped.length,
		retainedCount: retained.length,
		systemPrompt: systemMsg?.content ?? systemPrompt ?? null,
		postMessages,
	});

	return {compacted: true, messages: postMessages, preHash, postHash};
}
