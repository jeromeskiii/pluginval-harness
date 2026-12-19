// D2 Process seam (local backend) — argv arrays only, process group per command,
// group kill on timeout or AbortSignal, S1 containment + allowlist enforced inside seam.
import {spawn} from 'node:child_process';
import {confinePath, validateArgv, ContainmentError} from './containment.mjs';

const activePids = new Set();

export function killProcessGroup(pid) {
	if (!pid) return;
	try {
		process.kill(-pid, 'SIGKILL');
	} catch {
		try {
			process.kill(pid, 'SIGKILL');
		} catch {
			// Process already exited.
		}
	}
}

export function killAllProcesses() {
	for (const pid of activePids) {
		killProcessGroup(pid);
		activePids.delete(pid);
	}
}

export function createLocalProcessSeam(config) {
	return {
		kind: 'local',
		async exec(argv, {
			cwd = config.workspace,
			timeoutMs = config.processTimeoutMs ?? 60_000,
			signal,
			stdin,
			env = {},
			allowlist = config.execAllowlist,
			unsafeLocal = config.unsafeLocal,
			sandbox = 'local',
			bypassAllowlist = false,
			allowExternalCwd = false,
		} = {}) {
			if (signal?.aborted) throw new ContainmentError('ABORTED', 'process aborted before start');

			validateArgv(argv, {
				allowlist: bypassAllowlist ? [] : allowlist,
				unsafeLocal,
				sandbox,
			});

			const confinedCwd = cwd === config.workspace
				? config.workspace
				: allowExternalCwd && cwd === config.pluginvalRoot
					? config.pluginvalRoot
					: await confinePath(config.workspace, cwd, {allowSensitive: config.allowSensitive});

			const started = Date.now();
			const child = spawn(argv[0], argv.slice(1), {
				cwd: confinedCwd,
				detached: true,
				env: {...config.baseEnv, ...env},
				stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
			});

			if (child.pid) activePids.add(child.pid);

			let stdout = '';
			let stderr = '';
			const MAX_CAPTURE = 256 * 1024;
			child.stdout?.on('data', chunk => {
				if (stdout.length < MAX_CAPTURE) stdout += chunk.toString('utf8');
			});
			child.stderr?.on('data', chunk => {
				if (stderr.length < MAX_CAPTURE) stderr += chunk.toString('utf8');
			});

			if (stdin !== undefined && child.stdin) {
				child.stdin.end(stdin);
			}

			let timedOut = false;
			let aborted = false;

			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					timedOut = true;
					killProcessGroup(child.pid);
				}, timeoutMs);

				const onAbort = () => {
					aborted = true;
					killProcessGroup(child.pid);
				};

				signal?.addEventListener('abort', onAbort, {once: true});

				child.once('error', error => {
					clearTimeout(timer);
					signal?.removeEventListener('abort', onAbort);
					if (child.pid) activePids.delete(child.pid);
					reject(Object.assign(new Error(`spawn failed: ${error.message}`), {code: 'EXEC_SPAWN_FAILED'}));
				});

				child.once('close', (exitCode, termSignal) => {
					clearTimeout(timer);
					signal?.removeEventListener('abort', onAbort);
					if (child.pid) activePids.delete(child.pid);

					if (aborted) {
						reject(new ContainmentError('ABORTED', 'process aborted by signal'));
						return;
					}

					resolve({
						exitCode: exitCode ?? (timedOut ? 124 : 1),
						signal: termSignal ?? null,
						timedOut,
						stdout,
						stderr,
						durationMs: Date.now() - started,
					});
				});
			});
		},
		dispose() {
			killAllProcesses();
		},
	};
}
