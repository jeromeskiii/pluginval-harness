// K2 — Crash-safe tool pairing. On recovery from an aborted or crashed mid-tool run,
// synthesize an aborted tool_result for every tool_use_id in the open assistant turn
// that lacks a logged result, so resume never trips dangling-tool-call rejection.
export function findOpenToolCalls(events) {
	const done = new Set(
		events.filter(e => e.type === 'tool_result').map(e => e.payload?.tool_call_id).filter(Boolean),
	);
	const open = [];
	for (const e of events) {
		if (e.type === 'tool_use' && e.payload?.tool_call_id && !done.has(e.payload.tool_call_id)) {
			open.push({...e.payload, usedSeq: e.seq});
		}

		if (e.type === 'assistant_turn' && Array.isArray(e.payload?.tool_calls)) {
			for (const call of e.payload.tool_calls) {
				if (call.id && !done.has(call.id) && !open.some(o => o.tool_call_id === call.id)) {
					open.push({tool_call_id: call.id, tool: call.name, usedSeq: e.seq});
				}
			}
		}
	}

	return open;
}

export async function synthesizeMissingResults(events, append) {
	const open = findOpenToolCalls(events);
	const synthesized = [];
	for (const call of open) {
		const error = {code: 'ABORTED', message: 'crash/abort mid-tool; synthesized aborted tool_result (K2)'};
		const event = await append('tool_result', {
			tool_call_id: call.tool_call_id,
			tool: call.tool,
			ok: false,
			error,
			synthesized: true,
		});
		synthesized.push(event);
	}

	return synthesized;
}
