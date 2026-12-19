// D3 / D4 / E1 / K2 — End-to-end loop, multi-tool concurrency waves, schema repair cap,
// mid-tool drop recovery, spill-to-disk, and headless CLI NDJSON + bidirectional approvals.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {writeFile, readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createHarness, validateLog} from '../src/runtime/compose.mjs';
import {makeTempDirs, makeConfig, repoRoot} from './helpers.mjs';

test('D3 multi-tool turn: read-only calls batch concurrently, write is a barrier, emitted order preserved', async () => {
	const dirs = await makeTempDirs();
	await writeFile(path.resolve(dirs.workspace, 'a.py'), 'x = 1\n');
	await writeFile(path.resolve(dirs.workspace, 'b.py'), 'y = 2\n');
	const config = makeConfig(dirs);
	const events = [];

	const harness = await createHarness({
		config,
		goal: 'Read a.py and b.py then write out.txt',
		provider: 'mock',
		stream: e => events.push(e),
		mockSteps: [
			{
				toolCalls: [
					{id: 'c1', name: 'fs_read', args: {path: 'a.py'}},
					{id: 'c2', name: 'fs_read', args: {path: 'b.py'}},
					{id: 'c3', name: 'fs_write', args: {path: 'out.txt', content: 'done\n'}},
				],
			},
			{text: 'All done.'},
		],
		flags: {yes: true},
	});

	const res = await harness.run();
	assert.equal(res.ok, true);
	const waves = events.filter(e => e.type === 'tool_wave').map(e => e.payload);
	assert.equal(waves.length, 2);
	assert.equal(waves[0].mode, 'concurrent');
	assert.deepEqual(waves[0].tool_call_ids, ['c1', 'c2']);
	assert.equal(waves[1].mode, 'barrier');
	assert.deepEqual(waves[1].tool_call_ids, ['c3']);

	const resultIds = events.filter(e => e.type === 'tool_result').map(e => e.payload.tool_call_id);
	assert.deepEqual(resultIds, ['c1', 'c2', 'c3']);
	assert.equal(await readFile(path.resolve(dirs.workspace, 'out.txt'), 'utf8'), 'done\n');
	harness.dispose();
	await dirs.cleanup();
});

test('E1 schema repair cap=1: first invalid args gets error feedback, second consecutive fails terminally', async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs);
	const harness = await createHarness({
		config,
		goal: 'bad args twice',
		provider: 'mock',
		mockSteps: [
			{toolCalls: [{id: 'b1', name: 'fs_read', args: {}}]},
			{toolCalls: [{id: 'b2', name: 'fs_read', args: {path: 123}}]},
		],
		flags: {yes: true},
	});
	const res = await harness.run();
	assert.equal(res.ok, false);
	assert.match(res.reason, /schema repair cap/);
	harness.dispose();
	await dirs.cleanup();
});

test('E1 / K2: mid-tool stream drop pairs aborted tool_result and continues cleanly', async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs);
	const events = [];
	const harness = await createHarness({
		config,
		goal: 'recover mid-tool drop',
		provider: 'mock',
		stream: e => events.push(e),
		mockSteps: [
			{throwError: {emitPartialToolFirst: true, status: 500, retryable: true, message: 'drop'}},
			{text: 'Recovered cleanly after K2 pairing.'},
		],
		flags: {yes: true},
	});
	const res = await harness.run();
	assert.equal(res.ok, true);
	assert.equal(res.text, 'Recovered cleanly after K2 pairing.');
	const synth = events.find(e => e.type === 'tool_result' && e.payload.synthesized === true);
	assert.ok(synth);
	assert.equal(synth.payload.error.code, 'ABORTED');
	assert.deepEqual((await validateLog(harness.logPath)).issues, []);
	harness.dispose();
	await dirs.cleanup();
});

test('D3 afterTool spills large output to disk and redacts secrets', async () => {
	const dirs = await makeTempDirs();
	await writeFile(path.resolve(dirs.workspace, 'big.txt'), 'sk-1234567890abcdef123456 ' + 'x'.repeat(2000));
	const config = makeConfig(dirs, {maxToolOutputBytes: 256});
	const events = [];
	const harness = await createHarness({
		config,
		goal: 'read big file',
		provider: 'mock',
		stream: e => events.push(e),
		mockSteps: [
			{toolCalls: [{id: 'big1', name: 'fs_read', args: {path: 'big.txt'}}]},
			{text: 'read spilled'},
		],
		flags: {yes: true},
	});
	const res = await harness.run();
	assert.equal(res.ok, true);
	const tr = events.find(e => e.type === 'tool_result');
	assert.ok(tr.payload.result.spilled);
	const spilled = await readFile(tr.payload.result.spilled, 'utf8');
	assert.ok(!spilled.includes('sk-1234567890abcdef123456'));
	assert.ok(spilled.includes('[REDACTED:key]'));
	harness.dispose();
	await dirs.cleanup();
});

test('D4 CLI: bidirectional NDJSON approval stream and strict exit codes', async () => {
	const dirs = await makeTempDirs();
	const scriptPath = path.resolve(dirs.root, 'script.json');
	await writeFile(
		scriptPath,
		JSON.stringify([
			{toolCalls: [{id: 'w1', name: 'fs_write', args: {path: 'cli.txt', content: 'via stream\n'}}]},
			{text: 'CLI stream approved.'},
		]),
	);

	const proc = spawn(
		process.execPath,
		[
			path.resolve(repoRoot, 'src/cli/main.mjs'),
			'run',
			'Write cli.txt',
			'--provider', 'mock',
			'--script', scriptPath,
			'--workspace', dirs.workspace,
			'--approvals', 'stream',
			'--json',
		],
		{
			env: {...process.env, PV_SESSION_DIR: dirs.sessionDir, PV_SPILL_DIR: dirs.spillDir},
			stdio: ['pipe', 'pipe', 'pipe'],
		},
	);

	let stdout = '';
	let resolvedSent = false;
	proc.stdout.on('data', chunk => {
		stdout += chunk.toString('utf8');
		for (const line of stdout.split('\n').filter(Boolean)) {
			const ev = JSON.parse(line);
			if (ev.type === 'approval_requested' && !resolvedSent) {
				resolvedSent = true;
				proc.stdin.write(JSON.stringify({
					type: 'approval_resolved',
					approval_id: ev.payload.approval_id,
					decision: 'allow',
					grant_scope: 'session_tool',
				}) + '\n');
				proc.stdin.end();
			}
		}
	});

	const code = await new Promise(res => proc.once('close', res));
	assert.equal(code, 0);
	assert.equal(await readFile(path.resolve(dirs.workspace, 'cli.txt'), 'utf8'), 'via stream\n');
	await dirs.cleanup();
});
