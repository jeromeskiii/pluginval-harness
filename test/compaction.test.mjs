// P2 / E1 — Context compaction subsystem, open tool-pair protection, snapshot replay, overflow cap=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {shouldCompact, hasOpenToolPair, runCompaction} from '../src/runtime/compaction.mjs';
import {deriveMessages, validateReplay} from '../src/session/derive.mjs';
import {EventLog} from '../src/session/log.mjs';
import {createHarness} from '../src/runtime/compose.mjs';
import {makeTempDirs, makeConfig} from './helpers.mjs';

test('P2: never compacts across an open tool_use/tool_result pair', () => {
	const openMsgs = [
		{role: 'system', content: 'sys'},
		{role: 'user', content: 'go'},
		{role: 'assistant', content: '', tool_calls: [{id: 'tc1', name: 'fs_read'}]},
	];
	assert.equal(hasOpenToolPair(openMsgs), true);
	assert.equal(shouldCompact(openMsgs, [], {contextWindowTokens: 100, compactionMarginTokens: 10}, {force: true}), false);
});

test('P2: compaction logs snapshot and deriveMessages replays post-compaction identically', async () => {
	const dirs = await makeTempDirs();
	const log = await EventLog.open(path.resolve(dirs.sessionDir, 'comp.jsonl'), {sessionId: 'comp', workspace: dirs.workspace});
	await log.append('system_prompt', {content: 'sys'});
	for (let i = 1; i <= 6; i++) {
		await log.append('user_input', {content: `turn ${i} `.repeat(30)});
		await log.append('assistant_turn', {step: i, content: `reply ${i}`});
	}

	const before = deriveMessages(log.events);
	const res = await runCompaction({
		messages: before,
		systemPrompt: 'sys',
		pinnedFiles: [{path: 'README.md', bytes: 42, summary: 'important doc'}],
		config: {recentTurnsVerbatim: 2},
		emit: (t, p) => log.append(t, p),
	});
	assert.equal(res.compacted, true);

	await log.append('user_input', {content: 'after compaction'});
	const derived = deriveMessages(log.events);
	assert.equal(derived[0].role, 'system');
	assert.match(derived[1].content, /\[COMPACTION SUMMARY\]/);
	assert.match(derived[1].content, /README\.md/);
	assert.equal(derived.at(-1).content, 'after compaction');
	assert.deepEqual(validateReplay((await EventLog.load(log.path)).events), []);
	await dirs.cleanup();
});

test('E1: context overflow triggers P2 compaction once and retries', async () => {
	const dirs = await makeTempDirs();
	await writeFile(path.resolve(dirs.workspace, 'pin.txt'), 'pinned content');
	const config = makeConfig(dirs, {recentTurnsVerbatim: 1});
	const events = [];
	const harness = await createHarness({
		config,
		goal: 'first message',
		provider: 'mock',
		pinnedPaths: ['pin.txt'],
		stream: e => events.push(e),
		mockSteps: [
			{toolCalls: [{id: 'c1', name: 'fs_read', args: {path: 'pin.txt'}}]},
			{toolCalls: [{id: 'c2', name: 'fs_read', args: {path: 'pin.txt'}}]},
			{throwError: {code: 'CONTEXT_OVERFLOW', status: 400, message: 'maximum context length exceeded'}},
			{text: 'Succeeded after compaction'},
		],
		flags: {yes: true},
	});
	const res = await harness.run();
	assert.equal(res.ok, true);
	assert.equal(res.text, 'Succeeded after compaction');
	assert.ok(events.some(e => e.type === 'compaction'));
	assert.ok(events.some(e => e.type === 'recovery_attempted' && e.payload.kind === 'context_overflow'));
	harness.dispose();
	await dirs.cleanup();
});
