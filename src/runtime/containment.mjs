// S1 — Containment rules for FS and Process seams.
// FS: canonicalize + resolve against workspace root, reject symlink escapes,
// enforce sensitive-path denylist at read/glob time.
// Process: argv arrays only, no raw shell interpreters, no compound syntax in local mode.
import {realpath} from 'node:fs/promises';
import path from 'node:path';

export const SENSITIVE_PATTERNS = [
	/(^|\/)\.env(\.|$)/,
	/(^|\/)\.git(\/|$)/,
	/(^|\/)\.ssh(\/|$)/,
	/(^|\/)\.gnupg(\/|$)/,
	/(^|\/)\.aws(\/|$)/,
	/(^|\/)\.config\/gcloud(\/|$)/,
	/(^|\/)\.npmrc$/,
	/(^|\/)\.netrc$/,
	/(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/,
	/\.(pem|key|p12|pfx|kdbx)$/i,
];

export class ContainmentError extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

export const isSensitivePath = p => SENSITIVE_PATTERNS.some(re => re.test(String(p).replaceAll('\\', '/')));

const exists = async p => {
	try {
		await realpath(p);
		return true;
	} catch {
		return false;
	}
};

export async function confinePath(workspace, target, {allowSensitive = false} = {}) {
	if (!target || typeof target !== 'string') {
		throw new ContainmentError('INVALID_PATH', 'path must be a non-empty string');
	}

	const abs = path.resolve(workspace, target);
	if (!allowSensitive && isSensitivePath(abs)) {
		throw new ContainmentError('FS_SENSITIVE_PATH', `${target} matches sensitive-path denylist`);
	}

	// Walk up to the deepest existing ancestor to catch symlink escapes even for new files.
	let probe = abs;
	while (!(await exists(probe))) {
		const parent = path.dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}

	const realProbe = await realpath(probe);
	const realWorkspace = await realpath(workspace);
	const suffix = path.relative(probe, abs);
	const canonical = path.resolve(realProbe, suffix);
	const rel = path.relative(realWorkspace, canonical);
	if (rel.startsWith('..') || path.isAbsolute(rel)) {
		throw new ContainmentError('FS_PATH_ESCAPE', `${target} escapes workspace root`);
	}

	if (!allowSensitive && isSensitivePath(rel)) {
		throw new ContainmentError('FS_SENSITIVE_PATH', `${target} matches sensitive-path denylist`);
	}

	return canonical;
}

const RAW_SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'powershell', 'pwsh', 'cmd']);
const SHELL_SYNTAX = /(?:&&|\|\||[|&;><\n`]|\$\()/;

export function validateArgv(argv, {allowlist = [], unsafeLocal = false, sandbox = 'local'} = {}) {
	if (!Array.isArray(argv) || argv.length === 0 || !argv.every(a => typeof a === 'string' && a.length > 0)) {
		throw new ContainmentError('ARGV_REQUIRED', 'process_exec requires a non-empty string argv array');
	}

	const bin = path.basename(argv[0]);
	if (sandbox === 'local' && !unsafeLocal) {
		// Raw shells are blocked in local mode even if listed in allowlist (S1).
		if (RAW_SHELLS.has(bin)) {
			throw new ContainmentError('SHELL_BLOCKED', `raw shell interpreter '${argv[0]}' is blocked in local mode (S1)`);
		}

		for (const arg of argv.slice(1)) {
			if (SHELL_SYNTAX.test(arg)) {
				throw new ContainmentError('SHELL_SYNTAX', `compound shell syntax in arg ${JSON.stringify(arg)} is blocked in local mode (S1)`);
			}
		}
	}

	if (allowlist.length > 0 && !allowlist.includes(bin) && !allowlist.includes(argv[0])) {
		throw new ContainmentError('CMD_NOT_ALLOWLISTED', `command '${bin}' is not in execAllowlist`);
	}
}
