// D2 Tools seam — workspace + pluginval tools. Tools only call seams.

export function registerBuiltins(registry, {seams, config}) {
	registry.add({
		name: 'fs_read',
		description: 'Read a UTF-8 file inside the confined workspace.',
		riskTier: 'read',
		readOnly: true,
		concurrencySafe: true,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {path: {type: 'string', minLength: 1}},
			required: ['path'],
		},
		async run(args, {signal}) {
			const content = await seams.fs.readText(config.workspace, args.path, {signal});
			return {path: args.path, content, bytes: Buffer.byteLength(content)};
		},
		renderForUi: res => `read ${res.path} (${res.bytes} bytes)`,
	});

	registry.add({
		name: 'fs_glob',
		description: 'List files matching a glob pattern inside the confined workspace.',
		riskTier: 'read',
		readOnly: true,
		concurrencySafe: true,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {pattern: {type: 'string', minLength: 1}},
			required: ['pattern'],
		},
		async run(args, {signal}) {
			const files = await seams.fs.globFiles(config.workspace, args.pattern, {signal});
			return {pattern: args.pattern, files, count: files.length};
		},
		renderForUi: res => `glob ${res.pattern} -> ${res.count} files`,
	});

	registry.add({
		name: 'fs_write',
		description: 'Write a UTF-8 file inside the confined workspace.',
		riskTier: 'write',
		readOnly: false,
		concurrencySafe: false,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				path: {type: 'string', minLength: 1},
				content: {type: 'string'},
			},
			required: ['path', 'content'],
		},
		async run(args, {signal}) {
			return seams.fs.writeText(config.workspace, args.path, args.content, {signal});
		},
		renderForUi: res => `wrote ${res.path} (${res.bytes} bytes)`,
	});

	registry.add({
		name: 'process_exec',
		description: 'Execute a command via argv array inside the confined Process/Sandbox seam.',
		riskTier: 'process',
		readOnly: false,
		concurrencySafe: false,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				argv: {type: 'array', minItems: 1, items: {type: 'string'}},
				cwd: {type: 'string'},
				timeoutMs: {type: 'integer', minimum: 100, maximum: 600_000},
			},
			required: ['argv'],
		},
		async run(args, {signal}) {
			return seams.process.exec(args.argv, {
				cwd: args.cwd ?? config.workspace,
				timeoutMs: args.timeoutMs ?? config.processTimeoutMs,
				signal,
			});
		},
		renderForUi: res => `exec exit=${res.exitCode} (${res.durationMs}ms)`,
	});

	registry.add({
		name: 'pluginval_list',
		description: 'List VST3/AU/CLAP plugin bundles found under the workspace (for name resolution).',
		riskTier: 'read',
		readOnly: true,
		concurrencySafe: true,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {},
		},
		async run(_args, {signal}) {
			const plugins = await seams.pluginval.listPlugins(config.workspace, {signal});
			return {
				count: plugins.length,
				plugins: plugins.map(p => ({path: p, name: p.split(/[/\\]/).pop()})),
			};
		},
		renderForUi: res => `pluginval_list count=${res.count}`,
	});

	registry.add({
		name: 'pluginval_validate',
		description:
			'Validate a VST3/AU/CLAP plugin with pluginval. `plugin` may be an absolute/relative path, a bare name (e.g. "gain" or "pluginval Gain.vst3") resolved via workspace scan, or an AU id. Returns normalized JSON results.',
		riskTier: 'process',
		readOnly: false,
		concurrencySafe: false,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				plugin: {type: 'string', minLength: 1},
				strictnessLevel: {type: 'integer', minimum: 1, maximum: 10},
				skipGuiTests: {type: 'boolean'},
				timeoutMs: {type: 'integer', minimum: 1000, maximum: 600_000},
				repeat: {type: 'integer', minimum: 1, maximum: 50},
				randomise: {type: 'boolean'},
				verbose: {type: 'boolean'},
			},
			required: ['plugin'],
		},
		async run(args, {signal}) {
			return seams.pluginval.validate(config.workspace, {
				plugin: args.plugin,
				strictnessLevel: args.strictnessLevel ?? 5,
				skipGuiTests: args.skipGuiTests !== false,
				timeoutMs: args.timeoutMs ?? 30_000,
				repeat: args.repeat ?? 1,
				randomise: Boolean(args.randomise),
				verbose: Boolean(args.verbose),
				signal,
			});
		},
		renderForUi: res => `pluginval_validate success=${res.success} ${res.summary.passed}/${res.summary.tests} passed`,
	});

	registry.add({
		name: 'pluginval_run_tests',
		description: 'Run pluginval internal unit tests (no plugin binary required).',
		riskTier: 'process',
		readOnly: false,
		concurrencySafe: false,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {},
		},
		async run(_args, {signal}) {
			return seams.pluginval.runTests({signal});
		},
		renderForUi: res => `pluginval_run_tests success=${res.success} completed=${res.completed}`,
	});

	registry.add({
		name: 'pluginval_strictness_help',
		description: 'List pluginval tests that run at a given strictness level (1-10).',
		riskTier: 'read',
		readOnly: true,
		concurrencySafe: true,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {level: {type: 'integer', minimum: 1, maximum: 10}},
		},
		async run(args, {signal}) {
			return seams.pluginval.strictnessHelp(args.level ?? 5, {signal});
		},
		renderForUi: res => `pluginval_strictness_help level=${res.level} tests=${res.tests.length}`,
	});
}
