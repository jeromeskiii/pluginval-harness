#!/usr/bin/env node
// D4 — Headless CLI: primary surface with --json NDJSON streaming, strict exit codes,
// and bidirectional approvals over the same stream (P1 contract).
// Exit codes: 0 ok | 1 fatal/validation error | 2 usage | 3 denied/unsatisfied | 130 aborted.
import path from 'node:path';
import {createInterface} from 'node:readline';
import {readConfig} from '../runtime/config.mjs';
import {createHarness, validateLog, resumeSession, buildSeams} from '../runtime/compose.mjs';
import {EventLog} from '../session/log.mjs';
import {scrubEvents, replayScope, serializeLog} from '../session/retention.mjs';
import {Registry} from '../tools/registry.mjs';
import {registerBuiltins} from '../tools/builtin.mjs';
import {canonicalJson} from '../session/canonical.mjs';

const USAGE = `pluginval-harness — confined agent harness for pluginval

  pluginval-harness run <goal> [--provider mock|replay|openai] [--script FILE] [--fixture FILE]
                           [--record FILE] [--workspace DIR] [--session FILE] [--resume FILE]
                           [--yes] [--auto-write] [--auto-exec] [--non-interactive]
                           [--approvals stream|tty|deny] [--grant SPEC] [--sandbox local|docker]
                           [--pin FILE] [--pinned] [--verify-argv JSON] [--json]
  pluginval-harness replay --fixture FILE [--workspace DIR] [--yes] [--json]
  pluginval-harness validate <session.jsonl> [--json]
  pluginval-harness repair <session.jsonl> [--apply] [--json]
  pluginval-harness scrub <session.jsonl> [--now ISO] [--out FILE] [--as-fixture] [--json]
  pluginval-harness scope <session.jsonl> [--now ISO] [--json]
  pluginval-harness tools [--json]
  pluginval-harness pluginval-check [--json]
  pluginval-harness smoke [--json]
`;

const VALUE_FLAGS = new Set([
	'provider', 'script', 'fixture', 'record', 'workspace', 'session', 'resume',
	'approvals', 'grant', 'sandbox', 'pin', 'verify-argv', 'now', 'out',
	'api-key', 'base-url', 'model', 'max-steps', 'context-window',
]);

const MULTI_FLAGS = new Set(['grant', 'pin']);

function parseArgs(argv) {
	const [command = 'help', ...rest] = argv;
	const flags = {grant: [], pin: []};
	const positional = [];
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a.startsWith('--')) {
			const key = a.slice(2);
			if (VALUE_FLAGS.has(key)) {
				const val = rest[++i];
				if (MULTI_FLAGS.has(key)) flags[key].push(val);
				else flags[key] = val;
			} else {
				flags[key] = true;
			}
		} else {
			positional.push(a);
		}
	}

	return {command, flags, positional};
}

const outLine = (obj, asJson) => {
	if (asJson) process.stdout.write(`${canonicalJson(obj)}\n`);
	else process.stdout.write(`${JSON.stringify(obj)}\n`);
};

function parsePreGrants(specs = []) {
	const tools = [];
	const paths = [];
	for (const s of specs) {
		if (s.startsWith('path:')) paths.push(s.slice(5));
		else if (s.includes('@')) {
			const [tool, p] = s.split('@');
			if (tool) tools.push(tool);
			if (p) paths.push(p);
		} else {
			tools.push(s);
		}
	}

	return {tools, paths};
}

async function cmdRun(flags, goal, {isReplay = false} = {}) {
	const config = readConfig();
	if (flags.workspace) config.workspace = path.resolve(flags.workspace);
	if (flags.sandbox) config.sandbox = flags.sandbox;
	if (flags['max-steps']) config.maxSteps = Number(flags['max-steps']);
	if (flags['context-window']) config.contextWindowTokens = Number(flags['context-window']);

	const seams = buildSeams(config);
	let mockSteps = [];
	if (flags.script) {
		mockSteps = JSON.parse(await seams.fs.readRaw(path.resolve(flags.script)));
	}

	const approvalsMode = flags['non-interactive'] ? 'deny' : (flags.approvals ?? (process.stdin.isTTY ? 'tty' : 'stream'));
	const nonInteractive = approvalsMode === 'deny' || Boolean(flags['non-interactive']);
	const verifyExec = flags['verify-argv'] ? JSON.parse(flags['verify-argv']) : null;

	const rl = !nonInteractive && !flags.yes
		? createInterface({input: process.stdin, output: approvalsMode === 'tty' ? process.stderr : undefined, terminal: approvalsMode === 'tty'})
		: null;

	let harnessRef = null;
	if (rl && approvalsMode === 'stream') {
		rl.on('line', line => {
			if (!line.trim() || !harnessRef) return;
			try {
				const msg = JSON.parse(line);
				if (msg.type === 'approval_resolved' || msg.approval_id) {
					harnessRef.approval.resolve(msg);
				}
			} catch {
				// Ignore malformed surface input; pending approval will time out fail-closed.
			}
		});
	}

	const stream = event => {
		if (flags.json || event.type === 'approval_requested') {
			outLine(event, flags.json);
		}

		if (event.type === 'approval_requested' && rl && approvalsMode === 'tty' && harnessRef) {
			const p = event.payload;
			rl.question(`[pluginval-harness] approve ${p.tool} (${p.risk_tier}) ${p.args_summary}? [y/N/t=session_tool/p=session_path] `, ans => {
				const k = ans.trim().toLowerCase();
				harnessRef.approval.resolve({
					approval_id: p.approval_id,
					decision: k === 'y' || k === 't' || k === 'p' ? 'allow' : 'deny',
					grant_scope: k === 't' ? 'session_tool' : (k === 'p' ? 'session_path' : 'once'),
				});
			});
		}
	};

	const provider = isReplay ? 'replay' : (flags.provider ?? (flags.fixture ? 'replay' : 'mock'));
	const harness = await createHarness({
		config,
		goal,
		provider,
		mockSteps,
		fixturePath: flags.fixture,
		recordFixturePath: flags.record,
		resumeLogPath: flags.resume ? path.resolve(flags.resume) : null,
		pinnedPaths: flags.pin,
		verifyExec,
		flags: {
			yes: Boolean(flags.yes || (isReplay && flags.yes !== false)),
			autoWrite: Boolean(flags['auto-write']),
			autoExec: Boolean(flags['auto-exec']),
			nonInteractive,
			pinned: Boolean(flags.pinned),
			session: flags.session ? path.resolve(flags.session) : null,
			apiKey: flags['api-key'],
			baseUrl: flags['base-url'],
			model: flags.model,
			strictReplay: !flags.loose,
			preGrants: parsePreGrants(flags.grant),
		},
		stream,
	});
	harnessRef = harness;

	const onSigint = () => {
		harness.abort();
		process.exitCode = 130;
	};

	process.once('SIGINT', onSigint);
	try {
		const res = await harness.run();
		outLine({
			type: 'summary',
			ok: res.ok,
			code: res.code ?? null,
			reason: res.reason ?? null,
			text: res.text ?? '',
			sessionId: res.sessionId,
			logPath: res.logPath,
			state: res.state,
		}, flags.json);

		if (!res.ok) {
			if (res.code === 'ABORTED') process.exitCode = 130;
			else if (res.state?.denials?.length > 0) process.exitCode = 3;
			else process.exitCode = 1;
		}
	} finally {
		process.removeListener('SIGINT', onSigint);
		rl?.close();
		harness.dispose();
	}
}

async function cmdValidate(logPath, flags) {
	const res = await validateLog(path.resolve(logPath));
	outLine({
		ok: res.issues.length === 0,
		events: res.events.length,
		issues: res.issues,
		state: res.state,
	}, flags.json);
	process.exitCode = res.issues.length === 0 ? 0 : 1;
}

async function cmdRepair(logPath, flags) {
	const abs = path.resolve(logPath);
	let log;
	const report = await resumeSession(abs, async (type, payload) => {
		if (!flags.apply) return {type, payload, dryRun: true};
		log ??= await EventLog.resume(abs);
		return log.append(type, payload);
	});
	outLine({ok: true, synthesized: report.synthesized, applied: Boolean(flags.apply)}, flags.json);
}

async function cmdScrub(logPath, flags) {
	const config = readConfig();
	const seams = buildSeams(config);
	const abs = path.resolve(logPath);
	const {events} = await EventLog.load(abs);
	const now = flags.now ? Date.parse(flags.now) : Date.now();
	const {events: scrubbed, droppedSeqs} = scrubEvents(events, {now, asFixture: Boolean(flags['as-fixture'])});
	const out = path.resolve(flags.out ?? abs);
	await seams.fs.writeRaw(out, serializeLog(scrubbed));
	outLine({ok: true, kept: scrubbed.length, dropped: droppedSeqs.length, out}, flags.json);
}

async function cmdScope(logPath, flags) {
	const {events} = await EventLog.load(path.resolve(logPath));
	const now = flags.now ? Date.parse(flags.now) : Date.now();
	outLine({ok: true, scope: replayScope(events, {now})}, flags.json);
}

function cmdTools(flags) {
	const config = readConfig();
	const seams = buildSeams(config);
	const registry = new Registry();
	registerBuiltins(registry, {seams, config});
	outLine({tools: registry.list()}, flags.json);
}

async function cmdPluginvalCheck(flags) {
	const config = readConfig();
	const seams = buildSeams(config);
	try {
		const info = await seams.pluginval.doctor();
		outLine(info, flags.json);
	} finally {
		seams.process.dispose();
	}
}

async function cmdSmoke(flags) {
	const config = readConfig();
	if (!config.apiKey && !flags['api-key']) {
		outLine({ok: false, error: 'smoke test requires PV_API_KEY or OPENAI_API_KEY'}, flags.json);
		process.exitCode = 2;
		return;
	}

	await cmdRun({...flags, provider: 'openai', yes: true, 'max-steps': '2'}, 'Reply with exactly: smoke OK');
}

const usageFail = () => {
	process.stderr.write(USAGE);
	process.exitCode = 2;
};

async function main() {
	const {command, flags, positional} = parseArgs(process.argv.slice(2));
	switch (command) {
		case 'run':
			if (!positional[0] && !flags.resume && !flags.fixture) return usageFail();
			return cmdRun(flags, positional[0] ?? 'Resume session');
		case 'replay':
			if (!flags.fixture) return usageFail();
			return cmdRun(flags, positional[0] ?? null, {isReplay: true});
		case 'validate':
			if (!positional[0]) return usageFail();
			return cmdValidate(positional[0], flags);
		case 'repair':
			if (!positional[0]) return usageFail();
			return cmdRepair(positional[0], flags);
		case 'scrub':
			if (!positional[0]) return usageFail();
			return cmdScrub(positional[0], flags);
		case 'scope':
			if (!positional[0]) return usageFail();
			return cmdScope(positional[0], flags);
		case 'tools':
			return cmdTools(flags);
		case 'pluginval-check':
			return cmdPluginvalCheck(flags);
		case 'smoke':
			return cmdSmoke(flags);
		case 'help':
			process.stdout.write(USAGE);
			return;
		default:
			return usageFail();
	}
}

main().catch(error => {
	process.stdout.write(`${JSON.stringify({type: 'fatal', message: error.message})}\n`);
	process.exitCode = 1;
});
