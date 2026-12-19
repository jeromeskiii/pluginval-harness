// D5 — Static import boundary & env isolation lint.
import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');

async function walk(dir) {
	const out = [];
	for (const entry of await readdir(dir, {withFileTypes: true})) {
		const p = path.resolve(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await walk(p)));
		else if (p.endsWith('.mjs') || p.endsWith('.js')) out.push(p);
	}

	return out;
}

const importMatches = (src, mod) => new RegExp(`(?:from|import\\s*\\(|require\\s*\\()\\s*['"]${mod}['"]`).test(src);

const RULES = [
	{
		name: 'node:fs only in session/log, runtime/fs-local, and runtime/containment',
		check: (rel, src) =>
			(importMatches(src, 'node:fs(?:/promises)?') || importMatches(src, 'node:os'))
			&& !['src/session/log.mjs', 'src/runtime/fs-local.mjs', 'src/runtime/containment.mjs', 'src/runtime/config.mjs'].includes(rel),
	},
	{
		name: 'node:child_process only in runtime/process-local.mjs',
		check: (rel, src) => importMatches(src, 'node:child_process') && rel !== 'src/runtime/process-local.mjs',
	},
	{
		name: 'process.env only in runtime/config.mjs (D2)',
		check: (rel, src) => /\bprocess\.env\b/.test(src) && rel !== 'src/runtime/config.mjs',
	},
	{
		name: 'src/loop imports zero node:* builtins (D3)',
		check: (rel, src) => rel.startsWith('src/loop/') && /from\s+['"]node:/.test(src),
	},
	{
		name: 'src/tools never imports providers, node:fs, or node:child_process (D2)',
		check: (rel, src) =>
			rel.startsWith('src/tools/')
			&& (/(?:from|import)\s+[^'"]*['"][^'"]*llm/.test(src) || importMatches(src, 'node:fs(?:/promises)?') || importMatches(src, 'node:child_process')),
	},
	{
		name: 'fetch() only inside src/llm/openai.mjs',
		check: (rel, src) => /\bfetch\(/.test(src) && rel !== 'src/llm/openai.mjs',
	},
];

test('D5: module boundaries and Config seam invariants hold', async () => {
	const files = await walk(path.resolve(ROOT, 'src'));
	const violations = [];
	for (const f of files) {
		const rel = path.relative(ROOT, f).replaceAll('\\', '/');
		const src = await readFile(f, 'utf8');
		for (const r of RULES) {
			if (r.check(rel, src)) violations.push(`${rel}: ${r.name}`);
		}
	}

	assert.deepEqual(violations, [], `boundary violations:\n${violations.join('\n')}`);
});
