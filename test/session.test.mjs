// D1 / K2 — Event log, versioned derive, replay validator (fails on tampered log or perturbed derive),
// K2 crash-safe pairing, and D1 retention windows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {EventLog, DERIVE_VERSION} from '../src/session/log.mjs';
import {canonicalJson, fingerprint} from '../src/session/canonical.mjs';
import {deriveMessages, deriveState, validateReplay} from '../src/session/derive.mjs';
import {findOpenToolCalls, synthesizeMissingResults} from '../src/session/repair.mjs';
import {scrubEvents, replayScope, WINDOWS} from '../src/session/retention.mjs';
import {makeTempDirs} from './helpers.mjs';

test('D1: header carries deriveVersion and concurrent appends preserve hash chain', async () => {
	const dirs = await makeTempDirs();
	const log = await EventLog.open(path.resolve(dirs.sessionDir, 's.jsonl'), {sessionId: 's', workspace: dirs.workspace});
	await Promise.all([
		log.append('user_input', {content: 'hello'}),
		log.append('tool_use', {tool_call_id: 'tc1', tool: 'fs_read'}),
		log.append('tool_result', {tool_call_id: 'tc1', tool: 'fs_read', ok: true, result: {ok: 1}, fingerprint: fingerprint({ok: 1})}),
	]);
	const {events, issues} = await EventLog.load(log.path);
	assert.deepEqual(issues, []);
	assert.deepEqual(EventLog.verifyChain(events), []);
	assert.equal(events[0].payload.deriveVersion, DERIVE_VERSION);
	await dirs.cleanup();
});

test('D1 invariant: replay validator fails on tampered payload AND on perturbed derive', async () => {
	const dirs = await makeTempDirs();
	const log = await EventLog.open(path.resolve(dirs.sessionDir, 'r.jsonl'), {sessionId: 'r', workspace: dirs.workspace});
	await log.append('system_prompt', {content: 'sys'});
	await log.append('user_input', {content: 'hi'});
	const derived = deriveMessages(log.events);
	const tools = [{name: 'fs_read', description: 'read', schema: {type: 'object'}}];
	await log.append('llm_request', {
		step: 1,
		model: 'mock',
		tools,
		payloadFingerprint: fingerprint({messages: derived, tools}),
	});
	await log.append('tool_result', {
		tool_call_id: 'tc_1',
		tool: 'fs_read',
		ok: true,
		result: {path: 'a.py', content: 'x=1'},
		fingerprint: fingerprint({path: 'a.py', content: 'x=1'}),
	});

	const loaded = await EventLog.load(log.path);
	assert.deepEqual(validateReplay(loaded.events), []);

	// 1) Deliberately perturbed derive fails the validator.
	const perturbedIssues = validateReplay(loaded.events, {
		deriveFn: (evts, opts) => [...deriveMessages(evts, opts), {role: 'user', content: 'injected-drift'}],
	});
	assert.equal(perturbedIssues.length, 1);
	assert.match(perturbedIssues[0], /llm_request derive mismatch/);

	// 2) Tampered log payload fails both validator and hash chain.
	const raw = await readFile(log.path, 'utf8');
	await writeFile(log.path, raw.replace('x=1', 'x=999'));
	const tampered = await EventLog.load(log.path);
	assert.ok(validateReplay(tampered.events).length >= 1);
	assert.ok(EventLog.verifyChain(tampered.events).length >= 1);
	await dirs.cleanup();
});

test('D1 deriveState projects grants, denials, mutations, and usage', () => {
	const state = deriveState([
		{type: 'grant', payload: {scope: 'session_tool', tool: 'fs_write'}},
		{type: 'approval_denied', payload: {tool: 'process_exec', tool_call_id: 'tc1', reason: 'headless'}},
		{type: 'tool_result', payload: {tool: 'fs_write', ok: true, result: {path: 'src/a.py'}}},
		{type: 'llm_usage', payload: {input_tokens: 100, output_tokens: 25, cached_input_tokens: 80}},
		{type: 'run_finished', payload: {ok: true}},
	]);
	assert.equal(state.grants['tool:fs_write'], true);
	assert.equal(state.denials.length, 1);
	assert.deepEqual(state.mutations, ['src/a.py']);
	assert.equal(state.usage.cachedInputTokens, 80);
	assert.equal(state.status, 'completed');
});

test('K2: open tool_use calls are paired with synthesized aborted results', async () => {
	const events = [
		{seq: 1, type: 'assistant_turn', payload: {tool_calls: [{id: 'c1', name: 'fs_read'}, {id: 'c2', name: 'process_exec'}]}},
		{seq: 2, type: 'tool_result', payload: {tool_call_id: 'c1', tool: 'fs_read', ok: true}},
	];
	assert.deepEqual(findOpenToolCalls(events).map(c => c.tool_call_id), ['c2']);
	const appended = [];
	const res = await synthesizeMissingResults(events, async (type, payload) => {
		appended.push({type, payload});
		return payload;
	});
	assert.equal(res.length, 1);
	assert.equal(appended[0].payload.ok, false);
	assert.equal(appended[0].payload.error.code, 'ABORTED');
	assert.equal(appended[0].payload.synthesized, true);
});

test('D1 retention: 7d raw, 30d results, 1y skeleton, 90d pin cap, fixture exempt', () => {
	const now = Date.parse('2027-06-01T00:00:00Z');
	const daysAgo = d => new Date(now - d * 86_400_000).toISOString();
	const events = [
		{seq: 1, ts: daysAgo(100), type: 'session_header', payload: {pinned: true, deriveVersion: DERIVE_VERSION}},
		{seq: 2, ts: daysAgo(10), type: 'tool_result', payload: {tool: 'process_exec', ok: true, stdout: 'raw', result: {ok: 1}}},
		{seq: 3, ts: daysAgo(45), type: 'tool_result', payload: {tool: 'fs_read', ok: true, result: {content: 'big'}}},
		{seq: 4, ts: daysAgo(400), type: 'user_input', payload: {content: 'old'}},
	];

	const {events: scrubbed, droppedSeqs} = scrubEvents(events, {now});
	assert.equal(scrubbed[0].payload.pinned, false, 'pin expires after 90d');
	assert.equal(scrubbed[1].payload.stdout, undefined, 'raw bodies dropped after 7d');
	assert.equal(scrubbed[2].payload.result, undefined, 'tool results dropped after 30d');
	assert.equal(scrubbed[2].payload.scrubbed, true);
	assert.deepEqual(droppedSeqs, [4], 'skeleton dropped after 1y');
	assert.equal(replayScope(scrubbed, {now}), 'boundary-only');

	const asFixture = scrubEvents(events, {now, asFixture: true}).events;
	assert.equal(replayScope(asFixture, {now}), 'fixture');
	assert.ok(WINDOWS.rawBodies < WINDOWS.toolResults);
	void canonicalJson;
});
