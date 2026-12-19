import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {readConfig} from '../src/runtime/config.mjs';

export const repoRoot = path.resolve(import.meta.dirname, '..');

export async function makeTempDirs() {
	const root = await mkdtemp(path.resolve(tmpdir(), 'pv-test-'));
	const workspace = path.resolve(root, 'ws');
	const sessionDir = path.resolve(root, 'sessions');
	const spillDir = path.resolve(root, 'spill');
	await Promise.all([
		mkdir(workspace, {recursive: true}),
		mkdir(sessionDir, {recursive: true}),
		mkdir(spillDir, {recursive: true}),
	]);
	return {
		root,
		workspace,
		sessionDir,
		spillDir,
		cleanup: () => rm(root, {recursive: true, force: true}),
	};
}

export function makeConfig(dirs, overrides = {}) {
	return {
		...readConfig({}),
		workspace: dirs.workspace,
		sessionDir: dirs.sessionDir,
		spillDir: dirs.spillDir,
		approvalTimeoutMs: 500,
		processTimeoutMs: 30_000,
		...overrides,
	};
}
