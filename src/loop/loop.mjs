// D3 — Minimal Turn/Step loop (~240 lines). Zero node:* imports, zero feature flags.
// All behavior variance lives in four hooks: beforeStep, beforeTool, afterTool, beforeStop.
// E1 recovery caps: schema repair = 1, context overflow compaction = 1, mid-tool drop = 1 (K2).
import {validateArgs} from '../tools/schema.mjs';
import {canonicalJson, sha256} from '../session/canonical.mjs';
import {findOpenToolCalls} from '../session/repair.mjs';

const HOOKS = ['beforeStep', 'beforeTool', 'afterTool', 'beforeStop'];
const MAX_CAP = 1;

const parseToolArgs = rawArgs => {
	if (rawArgs && typeof rawArgs === 'object') return {ok: true, args: rawArgs};
	try {
		return {ok: true, args: JSON.parse(rawArgs || '{}')};
	} catch (error) {
		return {ok: false, error: `invalid JSON args: ${error.message}`};
	}
};

async function recordToolResult(ctx, {toolCallId, tool, ok, result, error, synthesized = false, terminalSchema = false}) {
	const payload = {
		tool_call_id: toolCallId,
		tool,
		ok,
		...(ok ? {result} : {error: error ?? {code: 'TOOL_FAILED', message: 'unknown error'}}),
		...(synthesized ? {synthesized: true} : {}),
	};
	payload.fingerprint = sha256(canonicalJson(ok ? result : (error ?? null)));
	await ctx.emit('tool_result', payload);
	return {tool_call_id: toolCallId, tool, ok, result, error, synthesized, terminalSchema};
}

async function gateCall(ctx, call) {
	try {
		return await ctx.hooks.beforeTool(ctx, call);
	} catch (error) {
		await ctx.emit('policy_error', {tool_call_id: call.id, tool: call.name, message: error.message});
		return {decision: 'deny', reason: `permission check failed (fail-closed): ${error.message}`, code: 'PERMISSION_CHECK_FAILED'};
	}
}

async function invokeTool(ctx, call) {
	const def = ctx.registry.get(call.name);
	const parsed = parseToolArgs(call.rawArgs);
	const argErrors = parsed.ok ? validateArgs(def.schema, parsed.args) : [parsed.error];
	if (argErrors.length > 0) {
		ctx.schemaErrors++;
		const terminal = ctx.schemaErrors > MAX_CAP;
		await ctx.emit('schema_error', {tool_call_id: call.id, tool: call.name, errors: argErrors, terminal});
		return {
			ok: false,
			terminalSchema: terminal,
			error: {code: 'ARGS_INVALID', message: `${terminal ? 'repair failed: ' : ''}${argErrors.join('; ')}`},
		};
	}

	ctx.schemaErrors = 0;
	try {
		const raw = await def.run(parsed.args, {signal: ctx.signal, config: ctx.config, state: ctx.state});
		const processed = await ctx.hooks.afterTool(ctx, {...call, args: parsed.args, def}, raw);
		return {ok: true, result: processed};
	} catch (error) {
		return {ok: false, error: {code: error.code ?? 'TOOL_FAILED', message: error.message}};
	}
}

// D3/K2 multi-tool turn: evaluate approvals in emitted order; execute approved consecutive
// readOnly + concurrencySafe calls in a bounded wave; write/process calls act as barriers.
async function executeToolCalls(ctx, toolCalls) {
	const prepared = [];
	for (const tc of toolCalls) {
		const def = ctx.registry.get(tc.name);
		const summary = (typeof tc.rawArgs === 'string' ? tc.rawArgs : canonicalJson(tc.rawArgs)).slice(0, 240);
		await ctx.emit('tool_use', {
			tool_call_id: tc.id,
			tool: tc.name,
			rawArgs: tc.rawArgs,
			args_summary: summary,
			riskTier: def?.riskTier ?? 'unknown',
		});

		if (!def) {
			prepared.push({tc, def: null, gate: {decision: 'unknown'}});
			continue;
		}

		const gate = await gateCall(ctx, {...tc, riskTier: def.riskTier, args_summary: summary, def});
		if (gate.decision !== 'allow') {
			await ctx.emit('approval_denied', {tool_call_id: tc.id, tool: tc.name, reason: gate.reason ?? 'denied'});
		}

		prepared.push({tc, def, gate});
	}

	const outcomes = [];
	const maxParallel = Math.max(1, ctx.config.maxParallel ?? 4);
	for (let i = 0; i < prepared.length;) {
		const item = prepared[i];
		if (item.gate.decision === 'unknown') {
			outcomes.push(await recordToolResult(ctx, {
				toolCallId: item.tc.id,
				tool: item.tc.name,
				ok: false,
				error: {code: 'UNKNOWN_TOOL', message: `unknown tool '${item.tc.name}'`},
			}));
			i++;
			continue;
		}

		if (item.gate.decision !== 'allow') {
			outcomes.push(await recordToolResult(ctx, {
				toolCallId: item.tc.id,
				tool: item.tc.name,
				ok: false,
				error: {code: item.gate.code ?? 'DENIED', message: item.gate.reason ?? 'denied by permission policy'},
			}));
			i++;
			continue;
		}

		if (item.def.readOnly && item.def.concurrencySafe) {
			const wave = [];
			while (i < prepared.length && wave.length < maxParallel) {
				const next = prepared[i];
				if (next.gate.decision !== 'allow' || !(next.def?.readOnly && next.def?.concurrencySafe)) break;
				wave.push(next);
				i++;
			}

			await ctx.emit('tool_wave', {
				mode: wave.length > 1 ? 'concurrent' : 'sequential',
				tool_call_ids: wave.map(w => w.tc.id),
			});
			const res = await Promise.all(wave.map(w => invokeTool(ctx, w.tc)));
			for (const [idx, w] of wave.entries()) {
				outcomes.push(await recordToolResult(ctx, {toolCallId: w.tc.id, tool: w.tc.name, ...res[idx]}));
			}
		} else {
			await ctx.emit('tool_wave', {mode: 'barrier', tool_call_ids: [item.tc.id]});
			const res = await invokeTool(ctx, item.tc);
			outcomes.push(await recordToolResult(ctx, {toolCallId: item.tc.id, tool: item.tc.name, ...res}));
			if (res.terminalSchema) outcomes[outcomes.length - 1].terminalSchema = true;
			i++;
		}
	}

	return outcomes;
}

export async function runLoop({goal, config, registry, llm, log, emit, hooks = {}, signal}) {
	for (const name of HOOKS) {
		if (typeof hooks[name] !== 'function') throw new Error(`missing required hook: ${name}`);
	}

	const ctx = {
		goal,
		config,
		registry,
		log,
		emit,
		hooks,
		signal,
		state: {mutations: [], step: 0},
		schemaErrors: 0,
	};

	const maxSteps = config.maxSteps ?? 16;
	let overflowRecovered = 0;
	let midToolRecovered = 0;
	let continuations = 0;
	let lastText = '';

	await emit('run_started', {workspace: config.workspace, goal});

	try {
		while (ctx.state.step < maxSteps) {
			if (signal?.aborted) throw Object.assign(new Error('run aborted'), {code: 'ABORTED'});
			ctx.state.step++;

			let forceCompaction = false;
			let response;
			for (;;) {
				const prepared = await hooks.beforeStep(ctx, {step: ctx.state.step, forceCompaction});
				await emit('llm_request', {
					step: ctx.state.step,
					model: prepared.model,
					payloadFingerprint: prepared.payloadFingerprint,
					tools: prepared.tools,
				});

				const partialCalls = [];
				try {
					response = await llm.complete(prepared, {
						signal,
						onDelta: d => {
							if (d.type === 'tool_use_start') {
								partialCalls.push({id: d.id, name: d.name, rawArgs: d.rawArgs ?? ''});
							}

							ctx.onStreamDelta?.(d);
						},
					});
					break;
				} catch (error) {
					if (error.code === 'CONTEXT_OVERFLOW' && overflowRecovered < MAX_CAP) {
						overflowRecovered++;
						forceCompaction = true;
						await emit('recovery_attempted', {kind: 'context_overflow', attempt: overflowRecovered});
						continue;
					}

					if (error.code === 'MID_TOOL_DROP' && midToolRecovered < MAX_CAP) {
						midToolRecovered++;
						await emit('recovery_attempted', {kind: 'mid_tool_drop', attempt: midToolRecovered});
						if (partialCalls.length > 0) {
							await emit('assistant_turn', {
								step: ctx.state.step,
								content: '',
								tool_calls: partialCalls,
								finishReason: 'interrupted',
							});
						}

						for (const open of findOpenToolCalls(log.events)) {
							await recordToolResult(ctx, {
								toolCallId: open.tool_call_id,
								tool: open.tool,
								ok: false,
								error: {code: 'ABORTED', message: 'stream dropped mid-tool; paired via K2'},
								synthesized: true,
							});
						}

						response = null;
						break;
					}

					throw error;
				}
			}

			if (!response) continue;

			lastText = response.text;
			await emit('llm_usage', {step: ctx.state.step, ...response.usage});
			await emit('assistant_turn', {
				step: ctx.state.step,
				content: response.text,
				tool_calls: response.toolCalls,
				finishReason: response.finishReason,
			});

			if (response.toolCalls.length > 0) {
				const outcomes = await executeToolCalls(ctx, response.toolCalls);
				if (outcomes.some(o => o.terminalSchema)) {
					await emit('run_finished', {ok: false, reason: 'schema repair cap exceeded (E1)'});
					return {ok: false, reason: 'schema repair cap exceeded (E1)', text: lastText, outcomes};
				}

				continue;
			}

			// No tool calls -> stopping is a decision, not a default (D3).
			const stop = await hooks.beforeStop(ctx, {step: ctx.state.step, text: lastText});
			if (!stop.stop && continuations < MAX_CAP) {
				continuations++;
				await emit('continuation', {reason: stop.reason ?? 'beforeStop requested continuation', attempt: continuations});
				if (stop.deltaPrompt) await emit('context_delta', {content: stop.deltaPrompt});
				continue;
			}

			if (!stop.stop) {
				await emit('run_finished', {ok: false, reason: stop.reason ?? 'goal unsatisfied after continuation cap'});
				return {ok: false, reason: stop.reason ?? 'goal unsatisfied', text: lastText};
			}

			await emit('run_finished', {ok: true, reason: stop.reason ?? 'completed'});
			return {ok: true, text: lastText, steps: ctx.state.step};
		}

		await emit('run_finished', {ok: false, reason: 'maxSteps reached'});
		return {ok: false, reason: 'maxSteps reached', text: lastText};
	} catch (error) {
		await emit('run_aborted', {code: error.code ?? 'FATAL', reason: error.message});
		return {ok: false, code: error.code ?? 'FATAL', reason: error.message, text: lastText};
	}
}
