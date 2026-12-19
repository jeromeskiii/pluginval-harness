// P1 / D4 — Permission tiers, scope downgrading, grant persistence/replay, fail-closed checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {Policy, RISK, createApprovalChannel} from '../src/runtime/permissions.mjs';
import {EventLog} from '../src/session/log.mjs';
import {Registry} from '../src/tools/registry.mjs';
import {registerBuiltins} from '../src/tools/builtin.mjs';
import {makeTempDirs} from './helpers.mjs';

test('P1 tiering: read auto-approves; write/process gate in non-interactive mode', () => {
	const p = new Policy({nonInteractive: true});
	assert.equal(p.evaluate('fs_read', {riskTier: RISK.READ}).decision, 'allow');
	const registry = new Registry();
	registerBuiltins(registry, {seams: {}, config: {}});
	assert.equal(registry.get('pluginval_strictness_help').riskTier, RISK.READ);
	assert.equal(p.evaluate('pluginval_strictness_help', {riskTier: RISK.READ}).decision, 'allow');
	assert.equal(registry.get('pluginval_list').riskTier, RISK.READ);
	assert.equal(p.evaluate('pluginval_list', {riskTier: RISK.READ}).decision, 'allow');
	assert.equal(registry.get('pluginval_validate').riskTier, RISK.PROCESS);
	assert.equal(p.evaluate('pluginval_validate', {riskTier: RISK.PROCESS}).decision, 'deny');
	assert.equal(p.evaluate('fs_write', {riskTier: RISK.WRITE, path: 'a.py'}).decision, 'deny');
	assert.equal(p.evaluate('process_exec', {riskTier: RISK.PROCESS}).decision, 'deny');
});

test('P1 approval protocol: persists grant in log, downgrades unoffered scope, reproduces on replay', async () => {
	const dirs = await makeTempDirs();
	const log = await EventLog.open(path.resolve(dirs.sessionDir, 'perm.jsonl'), {sessionId: 'perm', workspace: dirs.workspace});
	const seen = [];
	const emit = async (type, payload) => {
		const ev = await log.append(type, payload);
		seen.push(ev);
		return ev;
	};

	const channel = createApprovalChannel({emit, timeoutMs: 500, interactive: true});

	// 1) Process tier never offers session_path; attempting to escalate must downgrade to 'once'.
	const req1 = channel.request({
		tool_call_id: 'tc1',
		tool: 'process_exec',
		args_summary: '{"argv":["node"]}',
		riskTier: RISK.PROCESS,
		grant_scopes: ['once', 'session_tool'],
	});
	while (!seen.some(e => e.type === 'approval_requested')) await new Promise(r => setTimeout(r, 5));
	channel.resolve({approval_id: 'apr_tc1', decision: 'allow', grant_scope: 'session_path'});
	const dec1 = await req1;
	assert.equal(dec1.decision, 'allow');
	assert.equal(dec1.grant_scope, 'once', 'unoffered grant_scope must be downgraded');

	// 2) Write tier with session_path persists a grant event and reproduces via Policy.fromLog.
	const req2 = channel.request({
		tool_call_id: 'tc2',
		tool: 'fs_write',
		args_summary: '{"path":"app.py"}',
		riskTier: RISK.WRITE,
		grant_scopes: ['once', 'session_tool', 'session_path'],
		grant_value: 'app.py',
	});
	while (!seen.some(e => e.type === 'approval_requested' && e.payload.approval_id === 'apr_tc2')) {
		await new Promise(r => setTimeout(r, 5));
	}

	channel.resolve({approval_id: 'apr_tc2', decision: 'allow', grant_scope: 'session_path'});
	await req2;

	const loaded = await EventLog.load(log.path);
	const restored = Policy.fromLog(loaded.events, {nonInteractive: true});
	assert.equal(restored.evaluate('fs_write', {riskTier: RISK.WRITE, path: 'app.py'}).decision, 'allow');
	assert.equal(restored.evaluate('fs_write', {riskTier: RISK.WRITE, path: 'other.py'}).decision, 'deny');
	await dirs.cleanup();
});

test('P1 timeout and non-interactive channel resolve as deny', async () => {
	const events = [];
	const channel = createApprovalChannel({emit: async (t, p) => events.push({t, p}), timeoutMs: 30, interactive: true});
	const res = await channel.request({tool_call_id: 't_to', tool: 'fs_write', riskTier: RISK.WRITE});
	assert.equal(res.decision, 'deny');
	assert.equal(res.reason, 'approval timeout');

	const nonInt = createApprovalChannel({emit: async () => {}, interactive: false});
	const res2 = await nonInt.request({tool_call_id: 't_ni', tool: 'process_exec', riskTier: RISK.PROCESS});
	assert.equal(res2.decision, 'deny');
});
