// D2 FS seam — read/write/stat/glob with S1 containment inside the seam and AbortSignal.
import {readFile, writeFile, stat, glob as nodeGlob, mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {confinePath, ContainmentError} from './containment.mjs';

const throwIfAborted = signal => {
	if (signal?.aborted) throw new ContainmentError('ABORTED', 'fs operation aborted');
};

export function createFsSeam({allowSensitive = false} = {}) {
	return {
		async readText(workspace, target, {signal} = {}) {
			throwIfAborted(signal);
			const abs = await confinePath(workspace, target, {allowSensitive});
			throwIfAborted(signal);
			return readFile(abs, 'utf8');
		},

		async writeText(workspace, target, data, {signal} = {}) {
			throwIfAborted(signal);
			const abs = await confinePath(workspace, target, {allowSensitive});
			await mkdir(dirname(abs), {recursive: true});
			throwIfAborted(signal);
			await writeFile(abs, data, 'utf8');
			return {path: target, bytes: Buffer.byteLength(data)};
		},

		async statFile(workspace, target, {signal} = {}) {
			throwIfAborted(signal);
			const abs = await confinePath(workspace, target, {allowSensitive});
			const info = await stat(abs);
			return {path: target, size: info.size, isFile: info.isFile(), isDirectory: info.isDirectory()};
		},

		async globFiles(workspace, pattern, {signal, includeDirectories = false} = {}) {
			throwIfAborted(signal);
			const out = [];
			for await (const match of nodeGlob(pattern, {cwd: workspace})) {
				throwIfAborted(signal);
				try {
					const abs = await confinePath(workspace, match, {allowSensitive});
					const info = await stat(abs);
					if (info.isFile() || (includeDirectories && info.isDirectory())) out.push(match);
				} catch {
					// Escaping or sensitive entries are filtered inside the seam (S1).
				}
			}

			return out.sort();
		},

		async writeSpill(absPath, data) {
			await mkdir(dirname(absPath), {recursive: true});
			await writeFile(absPath, data, 'utf8');
			return {path: absPath, bytes: Buffer.byteLength(data)};
		},

		async readRaw(absPath) {
			return readFile(absPath, 'utf8');
		},

		async writeRaw(absPath, data) {
			await mkdir(dirname(absPath), {recursive: true});
			await writeFile(absPath, data, 'utf8');
		},
	};
}
