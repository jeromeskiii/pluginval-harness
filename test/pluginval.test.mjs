// pluginval integration — doctor, strictness help, validate gain VST3, S1 path rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import {accessSync, constants as fsConstants} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {buildSeams} from '../src/runtime/compose.mjs';
import {readConfig} from '../src/runtime/config.mjs';
import {
	isAuId,
	normalizeValidateReport,
	resolvePluginQuery,
	pluginBasename,
} from '../src/runtime/pluginval-seam.mjs';
import {makeTempDirs, makeConfig} from './helpers.mjs';

const exists = target => {
	try {
		accessSync(target, fsConstants.F_OK);
		return true;
	} catch {
		return false;
	}
};

const defaults = readConfig();
const PLUGINVAL_ROOT = defaults.pluginvalRoot;
const GAIN_VST3 = path.resolve(
	PLUGINVAL_ROOT,
	'Builds/Release/tests/test_plugins/gain/pluginval_gain_artefacts/Release/VST3/pluginval Gain.vst3',
);
const HAS_PLUGINVAL_BIN = exists(defaults.pluginvalBin);
const HAS_GAIN_VST3 = exists(GAIN_VST3);
const skipLive = !HAS_PLUGINVAL_BIN ? 'pluginval binary not available' : false;
const skipGain = !HAS_PLUGINVAL_BIN || !HAS_GAIN_VST3 ? 'pluginval gain VST3 not available' : false;

test('pluginval seam: doctor reports real pluginval version', {skip: skipLive}, async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs);
	const seams = buildSeams(config);
	try {
		const info = await seams.pluginval.doctor();
		assert.equal(info.ok, true);
		assert.match(String(info.version), /^\d+\.\d+/);
	} finally {
		seams.process.dispose();
		await dirs.cleanup();
	}
});

test('pluginval_strictness_help lists tests at level 1', {skip: skipLive}, async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs);
	const seams = buildSeams(config);
	try {
		const help = await seams.pluginval.strictnessHelp(1);
		assert.equal(help.level, 1);
		assert.ok(help.tests.length >= 1);
	} finally {
		seams.process.dispose();
		await dirs.cleanup();
	}
});

test('pluginval_validate runs strictness 1 on the gain VST3', {skip: skipGain}, async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs, {processTimeoutMs: 120_000});
	const seams = buildSeams(config);
	try {
		const result = await seams.pluginval.validate(dirs.workspace, {
			plugin: GAIN_VST3,
			strictnessLevel: 1,
			skipGuiTests: true,
			timeoutMs: 60_000,
		});
		assert.equal(result.success, true);
		assert.ok(result.summary.passed >= 1);
		assert.equal(result.summary.failed, 0);
	} finally {
		seams.process.dispose();
		await dirs.cleanup();
	}
});

test('pluginval path escape outside allow-roots is denied', async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs, {pluginAllowRoots: [dirs.workspace]});
	const seams = buildSeams(config);
	try {
		await assert.rejects(
			seams.pluginval.validate(dirs.workspace, {plugin: '/etc/passwd'}),
			e => e.code === 'FS_PATH_ESCAPE' || e.code === 'FS_SENSITIVE_PATH',
		);
	} finally {
		seams.process.dispose();
		await dirs.cleanup();
	}
});

test('pluginval missing binary degrades honestly', async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs, {pluginvalBin: path.resolve(dirs.root, 'missing-pluginval')});
	const seams = buildSeams(config);
	try {
		await assert.rejects(seams.pluginval.doctor(), e => e.code === 'PLUGINVAL_NOT_FOUND');
	} finally {
		seams.process.dispose();
		await dirs.cleanup();
	}
});

test('isAuId and normalizeValidateReport helpers', () => {
	assert.equal(isAuId('aufx Core Antr'), true);
	assert.equal(isAuId('MyPluginID'), true);
	assert.equal(isAuId('/path/to/x.vst3'), false);
	assert.equal(isAuId('plugin.vst3'), false);

	const normalized = normalizeValidateReport({
		pluginval_version: '2.0.0',
		command: 'validate',
		target: 'x.vst3',
		summary: {tests: 2, passed: 1, failed: 1, errors: 0},
		tests: [
			{name: 'ok', status: 'passed', messages: []},
			{name: 'bad', status: 'failed', messages: ['boom']},
		],
	}, {exitCode: 1});
	assert.equal(normalized.success, false);
	assert.equal(normalized.failures.length, 1);
	assert.equal(normalized.failures[0].name, 'bad');
});

test('resolvePluginQuery: exact basename > stem > unique substring > ambiguous', () => {
	const cands = [
		'/ws/a/pluginval Gain.vst3',
		'/ws/b/pluginval Tone Generator.vst3',
		'/ws/c/Other Gain.vst3',
	];
	assert.equal(resolvePluginQuery('pluginval Gain.vst3', cands), cands[0]);
	assert.equal(resolvePluginQuery('pluginval Tone Generator', cands), cands[1]);
	assert.equal(resolvePluginQuery('tone', cands), cands[1]);
	assert.throws(() => resolvePluginQuery('gain', cands), e => e.code === 'PLUGIN_AMBIGUOUS');
	assert.throws(() => resolvePluginQuery('pluginval', cands), e => e.code === 'PLUGIN_AMBIGUOUS');
	assert.equal(resolvePluginQuery('missing', cands), null);
	assert.equal(pluginBasename(cands[0]), 'pluginval Gain.vst3');
});

test('pluginval listPlugins scans workspace bundles and resolves bare names', async () => {
	const dirs = await makeTempDirs();
	const vstDir = path.resolve(dirs.workspace, 'Builds/Release/VST3');
	await mkdir(vstDir, {recursive: true});
	await mkdir(path.resolve(vstDir, 'pluginval Gain.vst3'), {recursive: true});
	await writeFile(path.resolve(vstDir, '._junk.vst3'), 'appledouble');
	await mkdir(path.resolve(dirs.workspace, 'node_modules/fake/Skip.vst3'), {recursive: true});

	const config = makeConfig(dirs);
	const seams = buildSeams(config);
	try {
		const listed = await seams.pluginval.listPlugins(dirs.workspace);
		assert.deepEqual(listed.map(pluginBasename), ['pluginval Gain.vst3']);

		const resolved = await seams.pluginval.resolvePlugin(dirs.workspace, 'gain');
		assert.equal(resolved, listed[0]);

		await assert.rejects(
			seams.pluginval.resolvePlugin(dirs.workspace, 'nope.vst3'),
			e => e.code === 'PLUGIN_NOT_FOUND',
		);
	} finally {
		seams.process.dispose();
		await dirs.cleanup();
	}
});

test('pluginval_validate resolves bare "gain" under pluginval workspace at strictness 5', {skip: skipGain}, async () => {
	const dirs = await makeTempDirs();
	const config = makeConfig(dirs, {
		workspace: PLUGINVAL_ROOT,
		pluginAllowRoots: [PLUGINVAL_ROOT],
		processTimeoutMs: 180_000,
	});
	const seams = buildSeams(config);
	try {
		const result = await seams.pluginval.validate(PLUGINVAL_ROOT, {
			plugin: 'gain',
			strictnessLevel: 5,
			skipGuiTests: true,
			timeoutMs: 90_000,
		});
		assert.equal(result.success, true);
		assert.equal(result.summary.failed, 0);
		assert.equal(result.summary.errors, 0);
		assert.ok(result.summary.passed >= 1);
	} finally {
		seams.process.dispose();
		await dirs.cleanup();
	}
});
