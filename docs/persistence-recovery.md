# Persistence and recovery

## Purpose

The local journal answers:

- which workers exist or existed;
- what state they were last recorded in;
- which events occurred, and in what order;
- which requests were open or resolved;
- which workspace and launch metadata were used;
- what happened before a restart or crash.

It does not try to prove what kept running outside the supervisor after the runtime was lost.

## Files

By default, under Pi's cwd:

```text
.pi-agy-fusion/
  events.jsonl
  snapshot.json
  gemini/
    <workerId>/
      antigravity-cli/
        settings.json
```

`.pi-agy-fusion/` is gitignored.

## Event journal

Each line of `events.jsonl` is an independent JSON event:

```json
{
  "eventId": "evt-...",
  "workerId": "wrk-...",
  "sequence": 3,
  "timestamp": "2026-12-02T00:00:00.000Z",
  "type": "worker_status_changed",
  "data": {}
}
```

Invariants:

- `sequence` is positive and monotonic per worker;
- append-only: prior events are never rewritten;
- unknown events are retained as forward-compatible data;
- corrupt lines are counted as invalid during load and do not abort recovery.

## Primary event types

| Event                                    | Meaning                                                  |
| ---------------------------------------- | -------------------------------------------------------- |
| `worker_registered`                      | aggregate created                                        |
| `worker_status_changed`                  | explicit state transition                                |
| `worker_patch`                           | metadata/workspace/launch/capabilities update            |
| `acp_initialized`                        | redacted/structural initialize response                  |
| `acp_session_started`                    | ACP session created and config options                   |
| `acp_config_applied`                     | config option applied                                    |
| `acp_update`                             | ACP notification persisted                               |
| `acp_prompt_finished`                    | terminal prompt response                                 |
| `acp_request_opened`                     | permission/elicitation opened                            |
| `acp_request_closed`                     | resolution/cancel/invalidation                           |
| `worker_steered` / `worker_steer_failed` | steering sent/failed                                     |
| `worker_cancel_sent`                     | cancellation sent                                        |
| `worker_completed`                       | `end_turn` accepted as completion                        |
| `worker_failed`                          | terminal failure                                         |
| `worker_cancelled`                       | terminal cancellation                                    |
| `worker_disconnected`                    | runtime lost/unknown                                     |
| `worker_reconciled`                      | restart reconciliation applied                           |
| `worker_runtime_closed`                  | local cleanup finished                                   |

## Snapshot

`snapshot.json` speeds up recovery. It does not replace the journal.

In `init()`:

1. the snapshot is read if it exists;
2. all of `events.jsonl` is read;
3. events are applied in order;
4. `eventSequence` is corrected to the highest value observed;
5. the updated snapshot is written.

If the snapshot is stale or corrupt, the journal remains authoritative.

## Writes and ordering

`WorkerStore` serializes writes through an in-memory queue. That prevents two concurrent operations from assigning the same sequence or partially interleaving events.

Listeners receive events after the reducer has been applied.

## Reconciliation

Correct recovery is not automatic reconnection. In this cut, the system is conservative:

- recorded state is visible immediately;
- live execution is unknown;
- active workers move to `disconnected`;
- open requests move to `invalidated`;
- stale requests cannot be answered.

## External validation

The Python utility checks structural integrity without Node:

```bash
uv run python/journal_verify.py .pi-agy-fusion/events.jsonl
```

It checks:

- valid JSON per line;
- ids/timestamps/type present;
- positive sequence;
- monotonic sequence per worker.

Included fixture:

```bash
uv run python/journal_verify.py tests/fixtures/events.jsonl
```

## Redaction and secrets

The journal may contain:

- worker prompts;
- permission-request summaries;
- ACP updates/tool payloads as emitted by the harness;
- workspace paths;
- config options and launch metadata.

It must not contain:

- `GEMINI_API_KEY`;
- CLIProxy/OpenRouter access keys;
- OAuth tokens;
- secret settings.

The system records only non-secret facts such as:

- `hasGeminiApiKey: boolean`;
- `geminiBaseUrlHost`;
- `envKeys`;
- `settingsKeys`.

Even so, prompts and tool payloads can contain secrets if the user includes them. See [`security.md`](security.md).

## Current limitations

- historical JSONL is not compacted or truncated;
- the snapshot is a simple optimization, not a database;
- there is no validated reattach to surviving `agy` processes;
- Langfuse export does not yet consume this journal.
