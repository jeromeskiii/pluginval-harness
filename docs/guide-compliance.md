# Harness Architecture — compliance map

Source: `/Users/ohmskiii/Downloads/harness_architecture_guide.md` (2026-12-18).

Run: `npm test`. Boundaries: `npm run lint:imports`.

Core D1–D5 / P1 / P2 / S1 / E1 / K1–K3 map to the same modules as the other guide harnesses
(`session/`, `llm/`, `tools/`, `loop/`, `runtime/`, `cli/`), proven by the shared suite
(`session.test.mjs`, `permissions.test.mjs`, `seams.test.mjs`, `loop.e2e.test.mjs`, …).

## Workspace layer (pluginval)

| Tool | Code | Test |
| :--- | :--- | :--- |
| `pluginval_list` | `listPlugins` | `pluginval listPlugins scans workspace…` |
| `pluginval_validate` | `pluginval-seam.mjs:validate` | `pluginval_validate runs strictness 1 on the gain VST3` |
| Bare-name resolve | `resolvePluginQuery` / `resolvePlugin` | `resolvePluginQuery…`, `pluginval_validate resolves bare "gain"…` |
| `pluginval_run_tests` | `runTests` | covered via doctor + CLI smoke |
| `pluginval_strictness_help` | `strictnessHelp` | `pluginval_strictness_help lists tests at level 1` |
| Doctor / missing binary | `doctor` | `pluginval seam: doctor…`, `pluginval missing binary…` |
| Path allow-roots (S1) | `resolvePlugin` | `pluginval path escape outside allow-roots is denied` |
| Report normalize | `normalizeValidateReport` | `isAuId and normalizeValidateReport helpers` |

Bridge binary default:
`/Volumes/Extreme SSD/Gitclones/AU-VST-CLAP_TLS/pluginval/Builds/Release/pluginval_artefacts/Release/pluginval.app/Contents/MacOS/pluginval`

## Deliberately not built

- No GUI surface for pluginval itself.
- Acceptance `pluginval test <config.json>` golden-file command not wrapped yet (validate + run-tests + strictness-help first).
- Live OpenAI smoke and Docker daemon runs are manual.
