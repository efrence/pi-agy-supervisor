# Capability matrix and validation status

Date: 2026-12-02  
Scope: phases 0–4 of `pi-agy-langfuse-implementation-plan.md`.

This matrix separates live evidence from behavior that is implemented and proven only against the simulator. Do not turn an `unverified` row into an architectural promise.

## Versions used in validation

| Component                  | Version                          |
| -------------------------- | -------------------------------- |
| Node.js                    | 22.23.5 (`>=22.19.0` required)   |
| Pi                         | 1.7.0                            |
| Antigravity CLI            | 1.5.22                           |
| `@agentclientprotocol/sdk` | 2.12.0                           |
| Vite+ / Vite               | 1.8.0 / 8.3.8                    |
| CLIProxyAPI                | 8.0.45                           |
| pnpm                       | workspace 10.x                   |

## Live results with `agy acp`

The live probe ran against the official `agy acp` server using:

- `modelProvider: "gemini"` materialized in an isolated temporary Gemini dir;
- `agy acp --gemini-dir <isolated-dir>`, without mutating the real HOME;
- `GEMINI_API_KEY` holding the local CLIProxy access key in memory only;
- `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317`, with no `/v1beta` suffix.

Credential values were not written to the journal, the repository, or the probe report.

| Capability                                | Status                                              | Evidence / caveat                                                                                                                                                                                                                            |
| ----------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ACP initialize                            | supported                                           | `protocolVersion=1`; agent `Antigravity ACP Server` 1.5.22                                                                                                                                                                                   |
| `session/new`                             | supported                                           | session created; 3 config options advertised (`model`, `thought_level`, `mode`)                                                                                                                                                              |
| text prompt                               | supported                                           | finished with `stopReason=end_turn`                                                                                                                                                                                                          |
| streaming session updates                 | supported                                           | 3 update notifications in the simple probe                                                                                                                                                                                                   |
| `session/cancel`                          | supported                                           | cancellation accepted and the prompt finished with `stopReason=cancelled`                                                                                                                                                                   |
| `session/list`                            | supported                                           | 2 sessions returned within the probe process                                                                                                                                                                                                 |
| model config option                       | shape supported                                     | values included `gemini-3.1-pro`, Gemini 4, and Gemini 3.x flashes                                                                                                                                                                           |
| permission requests                       | supported                                           | live scenario probe: `write_file` raised a permission request with options; after approval, the worker continued and wrote the file (free Ernie via alias, cost $0)                                                                          |
| elicitation/questions                     | supported                                           | live scenario probe: an elicitation request with a form schema (`oneOf` of options) was received and answered; the worker continued with the chosen option                                                                                   |
| mid-turn steering                         | supported with queue semantics, not interruption    | live evidence: the second `session/prompt` is accepted mid-turn, but the first prompt ran to completion (counted to 1000) before the steer was processed. It does NOT interrupt in-flight generation                                          |
| `session/resume` / `session/load`         | accepted; context continuity NOT verified           | cross-process resume accepted and `session/list` includes the session; the follow-up did not recall the original turn's codeword (`codewordRecalled=false`). Treat it as a fresh session with partial or empty history until new evidence |
| two independent workers                   | supported on the real harness                       | same-process and two-process concurrency verified with live scenario probes                                                                                                                                                                  |
| complex tool calling / large contexts     | unverified                                          | depends on the upstream model; ernie-5.5-flash-preview executed `write_file` correctly in probes                                                                                                                                             |

## Live scenario suite (2026-12-02, phase 3)

Suite run with `pnpm --filter @pi-agy-fusion/capability-probe` command `scenarios`, using the alias `gemini-4-neon` → `baidu/ernie-5.5-flash-preview:free` (OpenRouter, cost $0, 1M context, tools supported). Report at `/tmp/pi-agy-scenario-report-*.json`.

Findings that change design decisions:

1. **Steering is a queue, not an interruption.** The harness accepts the mid-turn prompt without error, but it does not interrupt the current generation. The UI and notifications must not promise "redirect in-flight"; the correct language is "queue guidance for the next decision point".
2. **Cross-process resume does not reliably restore memory** with this upstream. The supervisor must not assume context continuity after an agy process restart; the local pi-agy-fusion journal remains the source of truth for reconstructing state.
3. **Permissions and elicitation flow end to end** with a real, low-cost model: the action UI (phase 3) is viable as designed.

## CLIProxy/OpenRouter observations

CLIProxyAPI exposes a Gemini-compatible `/v1beta` surface and can translate models backed by OpenRouter. A simple live ACP prompt completed successfully through the user's normal instance even without permanent alias changes.

That result should not be over-generalized: a separate small file-write test did not emit a tool call in one run, and tool behavior depends on the upstream model.

An earlier isolated spike with a temporary CLIProxy on `:8318` validated the stronger path:

- `x-ai/grok-4.7` backed by OpenRouter was exposed through Gemini-compatible aliases;
- `agy acp` completed `initialize`, `session/new`, `session/prompt`, streaming tool-call updates, and created `hello-acp.txt` with the exact content `ok`;
- current `customModelsConfig` entries were not accepted through `session/set_config_option`;
- aliases remain the practical workaround when an exact upstream must be forced.

Aliases should therefore be treated as the robust configuration when exact upstream routing or strong tool use is required. The worker manager does not require them architecturally.

## Isolated Antigravity settings

`GEMINI_API_KEY` alone was not enough: `session/new` returned `Authentication required` until `modelProvider: "gemini"` was present in Antigravity settings.

ACP does not expose the root `--settings` flag, but `agy acp --gemini-dir` does work. The worker manager therefore supports per-worker isolation:

```json
{
  "settings": {
    "modelProvider": "gemini"
  }
}
```

It materializes only those non-secret settings at:

```text
.pi-agy-fusion/gemini/<workerId>/antigravity-cli/settings.json
```

with mode `0600`, passes `--gemini-dir`, and never mutates `~/.gemini`. Credential values remain environment variables and are not journaled.

## Deterministic local validation

Covered by Vitest using the in-process ACP simulator:

- journal ordering, persistence, and replay;
- worker completion and result capture;
- pending permission request and resolution;
- cancellation via `session/cancel`;
- steering as an additional `session/prompt`;
- restart/reconciliation invalidating stale requests and marking unknown execution as disconnected;
- session model application;
- concurrency of two independently identified workers;
- isolated Gemini settings materialization per worker;
- explicit `--gemini-dir`;
- rejection of secret-looking settings;
- git worktree as the default workspace;
- git worktree creation and collision rejection.

Current commands:

```bash
pnpm check
pnpm test
pnpm build
pnpm probe:mock
uv run python/journal_verify.py tests/fixtures/events.jsonl
```

All of them pass in the final local validation described in [`validation.md`](validation.md).
