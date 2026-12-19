// D5 Composition root — explicit module wiring, Disposable/AbortController lifecycle,
// replay validator, K2 crash recovery, and K3 fixture recording.
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {EventLog, PROMPT_TEMPLATE_VERSION} from '../session/log.mjs';
import {deriveMessages, deriveState, validateReplay} from '../session/derive.mjs';
import {synthesizeMissingResults} from '../session/repair.mjs';
import {canonicalJson, fingerprint} from '../session/canonical.mjs';
import {Registry} from '../tools/registry.mjs';
import {registerBuiltins} from '../tools/builtin.mjs';
import {createOpenAiAdapter} from '../llm/openai.mjs';
import {createMockAdapter} from '../llm/mock.mjs';
import {createReplayAdapter} from '../llm/fixture.mjs';
import {withTransportRetry} from '../llm/retry.mjs';
import {runLoop} from '../loop/loop.mjs';
import {createFsSeam} from './fs-local.mjs';
import {createLocalProcessSeam} from './process-local.mjs';
import {createDockerProcessSeam} from './sandbox-docker.mjs';
import {createPluginvalSeam} from './pluginval-seam.mjs';
import {Policy, createApprovalChannel} from './permissions.mjs';
import {createHooks, buildSystemPrompt} from './hooks.mjs';
import {redact} from './redaction.mjs';

export function buildSeams(config) {
	const fsSeam = createFsSeam({allowSensitive: config.allowSensitive});
	const localProc = createLocalProcessSeam(config);
	const processSeam = config.sandbox === 'docker'
		? createDockerProcessSeam(config, localProc)
		: localProc;
	const pluginvalSeam = createPluginvalSeam({config, fsSeam, processSeam: localProc});
	return {fs: fsSeam, process: processSeam, pluginval: pluginvalSeam};
}

export async function createHarness({
	config,
	goal,
	provider = 'mock',
	mockSteps = [],
	fixturePath = null,
	recordFixturePath = null,
	resumeLogPath = null,
	flags = {},
	stream = () => {},
	pinnedPaths = [],
	summarizer,
	verifyExec = null,
} = {}) {
	const ac = new AbortController();
	const seams = buildSeams(config);
	const sessionId = `pv_${randomUUID().slice(0, 8)}`;
	const logPath = resumeLogPath ?? flags.session ?? path.resolve(config.sessionDir, `${sessionId}.jsonl`);
	const systemPrompt = buildSystemPrompt();

	const log = resumeLogPath
		? await EventLog.resume(resumeLogPath)
		: await EventLog.open(logPath, {sessionId: flags.sessionId ?? sessionId, workspace: config.workspace, pinned: Boolean(flags.pinned)});

	const emit = async (type, payload) => {
		const scrubbed = redact(payload);
		const event = await log.append(type, scrubbed);
		stream({type, seq: event.seq, ts: event.ts, session_id: log.sessionId ?? sessionId, payload: scrubbed});
		return event;
	};

	if (resumeLogPath) {
		await synthesizeMissingResults(log.events, emit);
	} else {
		await emit('system_prompt', {content: systemPrompt, templateVersion: PROMPT_TEMPLATE_VERSION});
	}

	const pinnedFiles = [];
	for (const p of pinnedPaths) {
		const content = await seams.fs.readText(config.workspace, p, {signal: ac.signal});
		pinnedFiles.push({path: p, bytes: Buffer.byteLength(content), summary: content.slice(0, 120)});
		await emit('file_pinned', {path: p, bytes: Buffer.byteLength(content)});
	}

	const registry = new Registry();
	registerBuiltins(registry, {seams, config});

	const basePolicyOpts = {
		approveAll: flags.yes === true,
		autoWrite: flags.autoWrite === true,
		autoExec: flags.autoExec === true,
		nonInteractive: flags.nonInteractive === true,
		preGrants: flags.preGrants ?? {},
	};
	const policy = resumeLogPath
		? Policy.fromLog(log.events, basePolicyOpts)
		: new Policy(basePolicyOpts);

	const approval = createApprovalChannel({
		emit,
		timeoutMs: config.approvalTimeoutMs,
		interactive: !flags.nonInteractive,
	});

	let baseAdapter;
	let effectiveGoal = goal;
	if (provider === 'openai') {
		baseAdapter = createOpenAiAdapter({
			apiKey: flags.apiKey ?? config.apiKey,
			baseUrl: flags.baseUrl ?? config.baseUrl,
			model: flags.model ?? config.model,
		});
	} else if (provider === 'replay') {
		const raw = await seams.fs.readRaw(path.resolve(fixturePath));
		const records = raw.split('\n').filter(Boolean).map(l => JSON.parse(l));
		if (!effectiveGoal && records[0]?.goal) effectiveGoal = records[0].goal;
		baseAdapter = createReplayAdapter(records, {strict: flags.strictReplay !== false});
	} else {
		baseAdapter = createMockAdapter(mockSteps);
	}

	if (effectiveGoal && !resumeLogPath) {
		await emit('user_input', {content: effectiveGoal});
	}

	const recorded = [];
	const recordingAdapter = recordFixturePath
		? {
			name: baseAdapter.name,
			async *stream(request, opts) {
				const chunks = [];
				let text = '';
				const calls = new Map();
				let usage = {input_tokens: 0, output_tokens: 0, cached_input_tokens: 0};
				let finishReason = 'stop';

				for await (const d of baseAdapter.stream(request, opts)) {
					chunks.push(d);
					if (d.type === 'text_delta') text += d.text ?? '';
					if (d.type === 'tool_use_start') calls.set(d.index ?? calls.size, {id: d.id, name: d.name, rawArgs: d.rawArgs ?? ''});
					if (d.type === 'tool_use_delta') {
						const c = calls.get(d.index);
						if (c) c.rawArgs += d.argsDelta ?? '';
					}

					if (d.type === 'usage') usage = {input_tokens: d.input_tokens, output_tokens: d.output_tokens, cached_input_tokens: d.cached_input_tokens};
					if (d.type === 'finish') finishReason = d.reason ?? 'stop';
					yield d;
				}

				recorded.push(redact({
					promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
					goal: effectiveGoal ?? null,
					requestHash: fingerprint({messages: request.messages, tools: request.tools ?? []}),
					text,
					toolCalls: [...calls.values()],
					usage,
					finishReason,
				}));
			},
		}
		: baseAdapter;

	const llm = withTransportRetry(recordingAdapter, {
		maxAttempts: flags.maxTransportRetries ?? 3,
		baseDelayMs: flags.retryBaseDelayMs ?? 150,
		onRetry: info => emit('llm_retry', info),
	});

	const hooks = createHooks({
		config,
		seams,
		policy,
		approval,
		systemPrompt,
		pinnedFiles,
		summarizer,
		verifyExec,
	});

	return {
		sessionId: log.sessionId ?? sessionId,
		logPath,
		log,
		registry,
		policy,
		approval,
		seams,
		abort() {
			ac.abort();
		},
		async run() {
			const res = await runLoop({
				goal: effectiveGoal,
				config,
				registry,
				llm,
				log,
				emit,
				hooks,
				signal: ac.signal,
			});
			if (recordFixturePath && recorded.length > 0) {
				await seams.fs.writeRaw(
					path.resolve(recordFixturePath),
					recorded.map(r => canonicalJson(r)).join('\n') + '\n',
				);
			}

			return {...res, sessionId: log.sessionId ?? sessionId, logPath, state: deriveState(log.events)};
		},
		dispose() {
			ac.abort();
			seams.process.dispose();
		},
	};
}

export async function validateLog(logPath, {deriveFn = deriveMessages} = {}) {
	const {events, issues} = await EventLog.load(logPath);
	const chainIssues = EventLog.verifyChain(events);
	const replayIssues = validateReplay(events, {deriveFn});
	return {
		events,
		issues: [...issues, ...chainIssues, ...replayIssues],
		messages: deriveFn(events),
		state: deriveState(events),
	};
}

export async function resumeSession(logPath, append) {
	const {events} = await EventLog.load(logPath);
	const synthesized = await synthesizeMissingResults(events, append);
	return {events, synthesized: synthesized.length};
}
