# pluginval-harness

Confined coding-agent harness for **pluginval** (Tracktion audio plugin validator),
built to [`harness_architecture_guide.md`](/Users/ohmskiii/Downloads/harness_architecture_guide.md).
Zero npm dependencies, Node 24 ESM, headless NDJSON CLI first.

- Architecture map: [docs/guide-compliance.md](docs/guide-compliance.md)
- Tests: `npm test` (live pluginval tests skip when the binary/plugin is missing)
- CI: `.github/workflows/ci.yml` — Node 24, unit tests, import lint, offline replay

## Layout

```
src/session/   D1 event log · derive · retention · K2 pairing
src/llm/       D2 LLM seam
src/tools/     D2 tools: fs_* + pluginval_*
src/loop/      D3 four-hook loop
src/runtime/   FS/Process/Docker/Pluginval/Config seams, P1, P2, S1
src/cli/       D4 NDJSON CLI
```

## pluginval integration

`src/runtime/pluginval-seam.mjs` runs the built binary:

`…/pluginval/Builds/Release/pluginval_artefacts/Release/pluginval.app/Contents/MacOS/pluginval`

- `pluginval_list` — scan workspace for `*.vst3` / `*.component` / `*.clap` bundles
- `pluginval_validate` — `pluginval validate` with `--json-results`, normalized summary
- `pluginval_run_tests` — internal unit tests
- `pluginval_strictness_help` — tests at a given strictness level

`plugin` may be a path, a bare name (`gain`, `pluginval Gain.vst3`), or an AU id.
Bare names resolve against the workspace scan (exact basename → stem → unique substring).
Paths must be inside the workspace or under `PV_PLUGIN_ALLOW_ROOTS`
(default: pluginval root + `/Library/Audio/Plug-Ins` + `~/Library/Audio/Plug-Ins`).

Live runs need `--workspace` pointed at a checkout that contains the plugin artifacts,
not only the harness repo.

## Quick start

```sh
cd /Users/ohmskiii/Builds/Harnesses/pluginval-harness
npm test
npm run lint:imports
node src/cli/main.mjs pluginval-check --json
```

Offline replay:

```sh
node src/cli/main.mjs replay --fixture fixtures/week1-pluginval.jsonl --workspace fixtures/demo-ws --yes --json
# fixture goal: "List plugins in the workspace" (pluginval_list — no live binary)
```

Live LLM:

```sh
OPENAI_API_KEY=... node src/cli/main.mjs run \
  "Validate the gain VST3 at strictness 5 and summarize failures" \
  --provider openai \
  --workspace /path/to/plugin/project \
  --yes --json
```

## Environment

| Var | Meaning |
| :--- | :--- |
| `PV_API_KEY` / `OPENAI_API_KEY` | provider key |
| `PV_PLUGINVAL_ROOT` | pluginval checkout |
| `PV_PLUGINVAL_BIN` | pluginval binary |
| `PV_PLUGIN_ALLOW_ROOTS` | comma-separated roots for absolute plugin paths |
| `PV_SESSION_DIR` | session logs (`~/.pluginval-harness/sessions`) |
