// D2 / E1 / K1 / K3 — LLM streaming seam, transport retry vs mid-tool drop, record/replay, schema determinism.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {createMockAdapter} from '../src/llm/mock.mjs';
import {withTransportRetry} from '../src/llm/retry.mjs';
import {createReplayAdapter} from '../src/llm/fixture.mjs';
import {Registry} from '../src/tools/registry.mjs';
import {registerBuiltins} from '../src/tools/builtin.mjs';
import {canonicalJson} from '../src/session/canonical.mjs';
import {createHarness, buildSeams, validateLog} from '../src/runtime/compose.mjs';
import {makeTempDirs, makeConfig} from './helpers.mjs';

test('E1 transport retry: retries 429/5xx pre-tool, never retries mid-tool drop or auth', async () => {
	const retries = [];
	const mock = createMockAdapter([
		{throwError: {code: 'HTTP_ERROR', status: 429, retryable: true, message: 'rate limited'}},
		{text: 'recovered', usage: {input_tokens: 10, output_tokens: 5, cached_input_tokens: 4}},
	]);
	const llm = withTransportRetry(mock, {maxAttempts: 3, baseDelayMs: 1, onRetry: r => retries.push(r)});
	const res = await llm.complete({messages: [{role: 'user', content: 'hi'}], tools: []});
	assert.equal(res.text, 'recovered');
	assert.equal(retries.length, 1);
	assert.equal(retries[0].status, 429);

	// Mid-tool stream drop must NOT be retried by transport; surfaces MID_TOOL_DROP.
	const dropMock = createMockAdapter([
		{throwError: {emitPartialToolFirst: true, status: 500, retryable: true, message: 'socket reset'}},
	]);
	const dropLlm = withTransportRetry(dropMock, {maxAttempts: 3, baseDelayMs: 1});
	await assert.rejects(
		dropLlm.complete({messages: [], tools: []}),
		e => e.code === 'MID_TOOL_DROP' && e.emittedToolUse === true,
	);

	// Auth failure is fatal immediately (0 retries).
	let authTries = 0;
	const authMock = createMockAdapter([
		{throwError: {code: 'AUTH_FAILED', status: 401, retryable: false, message: 'bad key'}},
	]);
	const authLlm = withTransportRetry(authMock, {maxAttempts: 3, baseDelayMs: 1, onRetry: () => authTries++});
	await assert.rejects(authLlm.complete({messages: [], tools: []}), e => e.code === 'AUTH_FAILED');
	assert.equal(authTries, 0);
});

test('K1: tool schemas are frozen and deterministically sorted', () => {
	const reg = new Registry();
	registerBuiltins(reg, {seams: {}, config: {}});
	const a = canonicalJson(reg.schemasForLlm());
	const b = canonicalJson(reg.schemasForLlm());
	assert.equal(a, b);
	assert.equal(Object.isFrozen(reg.get('fs_read').schema), true);
	const names = reg.list().map(t => t.name);
	assert.deepEqual(names, [...names].sort((x, y) => x.localeCompare(y)));
});

test('K3: record -> offline replay produces exact state; template or hash drift fails', async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs);
	await writeFile(path.resolve(dirs.workspace, 'hello.py'), 'def greet():\n    return "hi"\n');
	const fixturePath = path.resolve(dirs.root, 'recorded.jsonl');

	const recHarness = await createHarness({
		config,
		goal: 'Read hello.py and summarize',
		provider: 'mock',
		recordFixturePath: fixturePath,
		mockSteps: [
			{toolCalls: [{id: 'c1', name: 'fs_read', args: {path: 'hello.py'}}]},
			{text: 'hello.py defines greet()'},
		],
		flags: {yes: true},
	});
	const recRes = await recHarness.run();
	assert.equal(recRes.ok, true);
	recHarness.dispose();

	// Replay offline in a fresh session against the same workspace.
	const repHarness = await createHarness({
		config,
		goal: 'Read hello.py and summarize',
		provider: 'replay',
		fixturePath,
		flags: {yes: true},
	});
	const repRes = await repHarness.run();
	assert.equal(repRes.ok, true);
	assert.equal(repRes.text, 'hello.py defines greet()');
	const check = await validateLog(repHarness.logPath);
	assert.deepEqual(check.issues, []);
	repHarness.dispose();

	// Template mismatch must fail loudly.
	const seams = buildSeams(config);
	const rawRecords = (await seams.fs.readRaw(fixturePath)).split('\n').filter(Boolean).map(l => JSON.parse(l));
	const badAdapter = createReplayAdapter(rawRecords, {templateVersion: 'wrong-version'});
	await assert.rejects(
		withTransportRetry(badAdapter, {maxAttempts: 1}).complete({messages: [], tools: []}),
		e => e.code === 'REPLAY_TEMPLATE_MISMATCH',
	);
	seams.process.dispose();
	await dirs.cleanup();
});
