// D2 Config/Secrets seam — the ONLY module allowed to read process.env.
import {homedir} from 'node:os';
import {resolve} from 'node:path';

const DEFAULT_ALLOWLIST = ['node', 'pluginval', 'git', 'rg', 'ls', 'cat', 'docker'];
const DEFAULT_ROOT = '/Volumes/Extreme SSD/Gitclones/AU-VST-CLAP_TLS/pluginval';
const DEFAULT_BIN = `${DEFAULT_ROOT}/Builds/Release/pluginval_artefacts/Release/pluginval.app/Contents/MacOS/pluginval`;

export function readConfig(env = process.env) {
	const pluginvalRoot = resolve(env.PV_PLUGINVAL_ROOT ?? DEFAULT_ROOT);
	const pluginvalBin = resolve(env.PV_PLUGINVAL_BIN ?? DEFAULT_BIN);

	const pluginAllowRoots = (env.PV_PLUGIN_ALLOW_ROOTS ?? [
		pluginvalRoot,
		'/Library/Audio/Plug-Ins',
		resolve(homedir(), 'Library/Audio/Plug-Ins'),
	].join(','))
		.split(',')
		.map(s => s.trim())
		.filter(Boolean)
		.map(p => resolve(p));

	return {
		baseEnv: {...env},
		workspace: resolve(env.PV_WORKSPACE ?? process.cwd()),
		sessionDir: resolve(env.PV_SESSION_DIR ?? resolve(homedir(), '.pluginval-harness', 'sessions')),
		spillDir: resolve(env.PV_SPILL_DIR ?? resolve(homedir(), '.pluginval-harness', 'spill')),
		apiKey: env.PV_API_KEY ?? env.OPENAI_API_KEY ?? '',
		baseUrl: env.PV_BASE_URL ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
		model: env.PV_MODEL ?? 'gpt-4o-mini',
		pluginvalRoot,
		pluginvalBin,
		pluginAllowRoots,
		sandbox: env.PV_SANDBOX ?? 'local',
		dockerImage: env.PV_DOCKER_IMAGE ?? 'node:24-alpine',
		dockerBin: env.PV_DOCKER_BIN ?? 'docker',
		unsafeLocal: env.PV_UNSAFE_LOCAL === '1',
		allowSensitive: env.PV_ALLOW_SENSITIVE === '1',
		execAllowlist: (env.PV_EXEC_ALLOWLIST ?? DEFAULT_ALLOWLIST.join(','))
			.split(',')
			.map(s => s.trim())
			.filter(Boolean),
		approvalTimeoutMs: Number(env.PV_APPROVAL_TIMEOUT_MS ?? 60_000),
		processTimeoutMs: Number(env.PV_PROCESS_TIMEOUT_MS ?? 120_000),
		maxToolOutputBytes: Number(env.PV_MAX_TOOL_OUTPUT ?? 64 * 1024),
		contextWindowTokens: Number(env.PV_CONTEXT_WINDOW ?? 128_000),
		compactionMarginTokens: Number(env.PV_COMPACTION_MARGIN ?? 16_000),
		recentTurnsVerbatim: Number(env.PV_RECENT_TURNS ?? 4),
		maxParallel: Number(env.PV_MAX_PARALLEL ?? 4),
		maxSteps: Number(env.PV_MAX_STEPS ?? 16),
	};
}
