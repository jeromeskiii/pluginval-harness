// D2 Process seam (Week-4 Docker sandbox backend) — same interface as local process
// seam, zero tool changes required. Wraps commands in `docker run --rm --network=none`.
import path from 'node:path';
import {validateArgv} from './containment.mjs';

export function createDockerProcessSeam(config, localProcessSeam) {
	const dockerBin = config.dockerBin ?? 'docker';
	const image = config.dockerImage ?? 'node:24-alpine';

	return {
		kind: 'docker',
		async exec(argv, {
			cwd = config.workspace,
			timeoutMs = config.processTimeoutMs ?? 60_000,
			signal,
			stdin,
			env = {},
		} = {}) {
			validateArgv(argv, {allowlist: [], sandbox: 'docker'});

			const relCwd = path.relative(config.workspace, path.resolve(config.workspace, cwd));
			const containerCwd = relCwd && !relCwd.startsWith('..')
				? path.posix.join('/workspace', relCwd.replaceAll('\\', '/'))
				: '/workspace';

			const envFlags = [];
			for (const [k, v] of Object.entries(env)) {
				envFlags.push('-e', `${k}=${v}`);
			}

			const dockerArgv = [
				dockerBin,
				'run',
				'--rm',
				'--network=none',
				'-v',
				`${config.workspace}:/workspace`,
				'-w',
				containerCwd,
				...envFlags,
				image,
				...argv,
			];

			return localProcessSeam.exec(dockerArgv, {
				cwd: config.workspace,
				timeoutMs,
				signal,
				stdin,
				sandbox: 'docker',
				bypassAllowlist: true,
			});
		},
		dispose() {
			localProcessSeam.dispose();
		},
	};
}
