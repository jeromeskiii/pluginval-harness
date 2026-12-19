// D2 pluginval seam — validate plugins, run internal tests, strictness help.
// Process + FS seams only. Plugin paths are confined to the workspace or an
// explicit plugin allow-root list (S1). AU ids (no path separators) pass through.
// Bare names resolve via workspace scan (exact basename > stem > unique substring).
import path from 'node:path';
import {confinePath, ContainmentError, isSensitivePath} from './containment.mjs';

const PLUGIN_EXT_RE = /\.(vst3|vst|component|clap)$/i;
const PLUGIN_GLOB = '**/*.{vst3,vst,component,clap}';
const SKIP_PATH_RE = /(?:^|\/)(?:node_modules|\.git|\.hg|DerivedData|__pycache__|\.cache)(?:\/|$)/;
const MAX_SCAN_DEPTH = 16;

export class PluginvalError extends Error {
	constructor(code, message, details = null) {
		super(message);
		this.code = code;
		this.details = details;
	}
}

export function isAuId(plugin) {
	const s = String(plugin ?? '').trim();
	if (!s) return false;
	if (path.isAbsolute(s) || s.includes('/') || s.includes('\\')) return false;
	if (/\.(vst3|vst|component|clap|dll|so|dylib)$/i.test(s)) return false;
	return true;
}

export function pluginBasename(pluginPath) {
	return path.basename(String(pluginPath ?? '').replace(/[/\\]+$/, ''));
}

export function pluginStem(pluginPath) {
	return pluginBasename(pluginPath).replace(PLUGIN_EXT_RE, '');
}

/** Rank matches: exact basename → exact stem → unique substring. Throws if ambiguous. */
export function resolvePluginQuery(query, candidates) {
	const q = String(query ?? '').trim();
	if (!q) return null;
	const qLower = q.toLowerCase();
	const qStem = qLower.replace(PLUGIN_EXT_RE, '');
	const list = (candidates ?? []).map(String);

	const pick = (matches, reason) => {
		if (matches.length === 1) return matches[0];
		if (matches.length > 1) {
			throw new PluginvalError(
				'PLUGIN_AMBIGUOUS',
				`ambiguous plugin "${q}" (${reason}): ${matches.map(pluginBasename).join(', ')}`,
				{query: q, candidates: matches},
			);
		}

		return null;
	};

	const byBase = list.filter(c => pluginBasename(c).toLowerCase() === qLower);
	const exactBase = pick(byBase, 'exact basename');
	if (exactBase) return exactBase;

	const byStem = list.filter(c => pluginStem(c).toLowerCase() === qStem);
	const exactStem = pick(byStem, 'exact stem');
	if (exactStem) return exactStem;

	const bySub = list.filter(c => pluginBasename(c).toLowerCase().includes(qStem));
	return pick(bySub, 'substring');
}

export function normalizeValidateReport(raw, {exitCode = 0} = {}) {
	const summary = raw?.summary ?? {};
	const tests = Array.isArray(raw?.tests) ? raw.tests : [];
	const failed = Number(summary.failed ?? 0);
	const errors = Number(summary.errors ?? 0);
	const passed = Number(summary.passed ?? Math.max(0, tests.length - failed - errors));
	const total = Number(summary.tests ?? tests.length);
	return {
		success: failed === 0 && errors === 0 && exitCode === 0,
		exitCode,
		pluginvalVersion: raw?.pluginval_version ?? null,
		command: raw?.command ?? 'validate',
		target: raw?.target ?? null,
		durationMs: raw?.duration_ms ?? null,
		summary: {tests: total, passed, failed, errors},
		failures: tests
			.filter(t => t.status === 'failed' || t.status === 'error')
			.map(t => ({
				name: t.name,
				status: t.status,
				messages: t.messages ?? [],
			})),
		tests: tests.map(t => ({
			name: t.name,
			status: t.status,
			durationMs: t.duration_ms ?? null,
			messages: t.messages ?? [],
		})),
	};
}

export function createPluginvalSeam({config, fsSeam, processSeam}) {
	const run = async (argv, {cwd, timeoutMs, signal} = {}) => {
		try {
			return await processSeam.exec(argv, {
				cwd: cwd ?? config.workspace,
				timeoutMs: timeoutMs ?? config.processTimeoutMs,
				signal,
				bypassAllowlist: true,
			});
		} catch (error) {
			if (error instanceof ContainmentError || error.code === 'ABORTED') throw error;
			throw new PluginvalError(
				'PLUGINVAL_NOT_FOUND',
				`pluginval missing or failed to spawn (${config.pluginvalBin}). Build with cmake in ${config.pluginvalRoot}. ${error.message}`,
			);
		}
	};

	const listPlugins = async (workspace, {signal} = {}) => {
		const rels = await fsSeam.globFiles(workspace, PLUGIN_GLOB, {
			signal,
			includeDirectories: true,
		});
		const out = [];
		for (const rel of rels) {
			const base = pluginBasename(rel);
			if (base.startsWith('._')) continue;
			if (SKIP_PATH_RE.test(rel.replaceAll('\\', '/'))) continue;
			const depth = rel.replaceAll('\\', '/').split('/').length;
			if (depth > MAX_SCAN_DEPTH) continue;
			out.push(path.resolve(workspace, rel));
		}

		return out.sort();
	};

	const resolvePlugin = async (workspace, plugin, {signal} = {}) => {
		if (!plugin || typeof plugin !== 'string') {
			throw new PluginvalError('PLUGIN_REQUIRED', 'plugin path or AU id is required');
		}

		const trimmed = plugin.trim();
		const hasSep = trimmed.includes('/') || trimmed.includes('\\');
		const looksLikePath = path.isAbsolute(trimmed) || hasSep;

		// Bare name / filename: prefer workspace discovery before AU passthrough.
		if (!looksLikePath) {
			const candidates = await listPlugins(workspace, {signal});
			const matched = resolvePluginQuery(trimmed, candidates);
			if (matched) return matched;
			if (isAuId(trimmed)) return trimmed;
			throw new PluginvalError(
				'PLUGIN_NOT_FOUND',
				`no plugin matching "${trimmed}" under workspace${candidates.length ? `; candidates: ${candidates.map(pluginBasename).join(', ')}` : ''}`,
				{query: trimmed, candidates},
			);
		}

		if (isSensitivePath(trimmed)) {
			throw new ContainmentError('FS_SENSITIVE_PATH', `${trimmed} matches sensitive-path denylist`);
		}

		const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(workspace, trimmed);

		// Workspace-relative or absolute-under-workspace.
		try {
			return await confinePath(workspace, path.isAbsolute(trimmed) ? abs : trimmed, {
				allowSensitive: config.allowSensitive,
			});
		} catch (error) {
			if (error.code !== 'FS_PATH_ESCAPE') throw error;
		}

		const allowed = (config.pluginAllowRoots ?? []).some(root => {
			const rel = path.relative(root, abs);
			return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
		});
		if (!allowed) {
			throw new ContainmentError(
				'FS_PATH_ESCAPE',
				`${trimmed} escapes workspace and is not under PV_PLUGIN_ALLOW_ROOTS`,
			);
		}

		return abs;
	};

	return {
		listPlugins,
		resolvePlugin,

		async doctor({signal} = {}) {
			const res = await run([config.pluginvalBin, '--version'], {signal});
			if (res.exitCode !== 0) {
				throw new PluginvalError('PLUGINVAL_FAILED', res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`);
			}

			const version = (res.stdout.match(/pluginval\s*-\s*([0-9.]+)/i) ?? [])[1]
				?? res.stdout.trim().split('\n').find(Boolean)
				?? 'unknown';
			return {
				ok: true,
				version,
				pluginvalRoot: config.pluginvalRoot,
				pluginvalBin: config.pluginvalBin,
			};
		},

		async validate(workspace, {
			plugin,
			strictnessLevel = 5,
			skipGuiTests = true,
			timeoutMs = 30_000,
			repeat = 1,
			randomise = false,
			verbose = false,
			sampleRates = null,
			blockSizes = null,
			signal,
		} = {}) {
			const target = await resolvePlugin(workspace, plugin, {signal});
			const outDir = path.resolve(config.spillDir, `validate-${Date.now()}`);
			const jsonPath = path.resolve(outDir, 'results.json');
			await fsSeam.writeRaw(path.resolve(outDir, '.keep'), '');

			const argv = [
				config.pluginvalBin,
				'validate',
				`--strictness-level=${strictnessLevel}`,
				`--timeout-ms=${timeoutMs}`,
				`--repeat=${repeat}`,
				`--json-results=${jsonPath}`,
				`--output-dir=${outDir}`,
			];
			if (skipGuiTests) argv.push('--skip-gui-tests');
			if (randomise) argv.push('--randomise');
			if (verbose) argv.push('--verbose');
			if (sampleRates?.length) argv.push(`--sample-rates=${sampleRates.join(',')}`);
			if (blockSizes?.length) argv.push(`--block-sizes=${blockSizes.join(',')}`);
			argv.push(target);

			const res = await run(argv, {
				signal,
				timeoutMs: Math.max(config.processTimeoutMs, Number(timeoutMs) + 15_000),
			});
			if (res.timedOut) {
				throw new PluginvalError('PLUGINVAL_TIMEOUT', `pluginval validate timed out after ${res.durationMs}ms`);
			}

			let raw = null;
			try {
				raw = JSON.parse(await fsSeam.readRaw(jsonPath));
			} catch (error) {
				throw new PluginvalError(
					'PLUGINVAL_JSON_UNPARSEABLE',
					`json-results missing or invalid: ${error.message}. stderr=${(res.stderr || res.stdout).slice(0, 400)}`,
				);
			}

			return normalizeValidateReport(raw, {exitCode: res.exitCode});
		},

		async runTests({signal} = {}) {
			const res = await run([config.pluginvalBin, 'run-tests'], {
				signal,
				timeoutMs: Math.max(config.processTimeoutMs, 60_000),
			});
			if (res.timedOut) {
				throw new PluginvalError('PLUGINVAL_TIMEOUT', `pluginval run-tests timed out after ${res.durationMs}ms`);
			}

			const text = `${res.stdout}\n${res.stderr}`;
			const completed = [...text.matchAll(/Completed tests in:\s*(.+)/g)].map(m => m[1].trim());
			const failed = [...text.matchAll(/!!! Test .* failed:/g)].length
				+ [...text.matchAll(/FAILED!!/g)].length;
			return {
				success: res.exitCode === 0 && failed === 0,
				exitCode: res.exitCode,
				completed: completed.length,
				tests: completed,
				preview: text.slice(0, 2000),
			};
		},

		async strictnessHelp(level = 5, {signal} = {}) {
			const res = await run([config.pluginvalBin, 'strictness-help', String(level)], {signal});
			if (res.exitCode !== 0) {
				throw new PluginvalError('PLUGINVAL_FAILED', res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`);
			}

			const lines = res.stdout.split('\n').map(l => l.trim()).filter(Boolean);
			const tests = lines.filter(l => !l.startsWith('Tests at') && !l.startsWith('pluginval'));
			return {level: Number(level), tests, text: res.stdout.trim()};
		},
	};
}
