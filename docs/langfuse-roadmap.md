# Langfuse integration roadmap

> **Update 2026-12-02 (implemented in phase 4):** Langfuse Cloud **retired the v3 ingestion API on 2026-11-16** — the classic endpoint `POST /api/public/ingestion` returns 410 for everything except scores. The implemented exporter uses **OTLP/HTTP JSON** against `POST {host}/api/public/otel/v1/traces`, validated end-to-end against Langfuse Cloud v4.92.0 (worker spans, tools, and events visible in the real project). Queries use `GET /api/public/v2/observations?traceId=<hex>` (the v3 trace endpoints are retired as well). The sections below describe the original design; where they differ, this note and the code in `packages/core/src/infrastructure/langfuse/` take precedence.
>
> OTel design decisions that replace v3 assumptions:
>
> - **OTel spans do not support upsert.** They are emitted once, on completion: tool calls export when they complete or fail, and the worker root span exports when the worker reaches a terminal state. Short operations continue to export incrementally; we do not depend on a long-lived span for live activity.
> - **Deterministic hex IDs:** `traceId = sha256("worker:<workerId>")[0:32]`, with spans derived the same way. Replay after restart reproduces identical IDs; checkpoints in `langfuse-checkpoints.json` suppress re-emission of spans already confirmed. Residual duplicates occur only if the process dies between a successful POST and the checkpoint write (documented at-least-once).
> - **The traceId is no longer the literal workerId** — it is the derived hex. The `worker_trace` tool performs the conversion internally.
> - The mapping `langfuse.observation.type=event` works: steer/requests appear as EVENTs in the Langfuse view (verified in cloud).

## Current state

Langfuse is not part of the implemented phases 0–2. That omission is deliberate: live control must depend on the local journal and the ACP runtime, not on an external telemetry service.

## The right role for Langfuse

Langfuse should be:

- a queryable history;
- observability, cost, and traces;
- after-the-fact analysis;
- correlation by `traceId`/`sessionId`/`workerId`.

It must not be:

- a permission decision store;
- the worker control plane;
- a prompt queue;
- a restart-recovery mechanism;
- the source of truth for cancellation or steering.

## Target architecture

```mermaid
flowchart LR
    Store["WorkerStore events"] --> Queue["local export queue"]
    Queue --> Exporter["Langfuse exporter adapter"]
    Exporter --> Langfuse["Langfuse"]
    Exporter --> Checkpoint["local checkpoint/idempotency"]
```

Rules:

- asynchronous consumption;
- retries with backoff;
- checkpoints per event/worker/sequence;
- redaction and truncation before data leaves the process;
- a Langfuse failure does not change worker state;
- restart resumes export without duplicating where possible.

## Proposed mapping

| Local concept          | Langfuse concept                                 |
| ---------------------- | ------------------------------------------------ |
| worker                 | trace or root span, depending on the final model |
| initial prompt         | trace input                                      |
| ACP session            | session id/metadata                              |
| `session/update`       | observation/event, depending on semantics        |
| permission/elicitation | human-in-the-loop event                          |
| steering               | additional input/event                           |
| completion             | final output/status                              |
| error                  | error/status metadata                            |
| upstream metadata      | metadata, never a secret                         |

The exact proposal requires reviewing the current Langfuse API/SDK before implementation.

## Data that must be redacted

- secrets and API keys;
- OAuth tokens;
- cookies;
- sensitive paths when policy requires it;
- large payloads;
- personal data not needed for debugging;
- file contents unless explicitly opted in.

## Expected future configuration

Conceptual example:

```json
{
  "langfuse": {
    "enabled": false,
    "host": "https://cloud.langfuse.com",
    "publicKeyEnv": "LANGFUSE_PUBLIC_KEY",
    "secretKeyEnv": "LANGFUSE_SECRET_KEY",
    "exportEvents": true,
    "exportPayloads": false,
    "maxPayloadChars": 4000
  }
}
```

Secrets must come from the environment or a secret manager, never from the journal or the repo.

## Mistakes that must not be repeated

- blocking `worker_spawn` on export;
- losing control because Langfuse is down;
- reconstructing operational state by reading traces;
- writing permission responses to telemetry before they are applied locally;
- assuming Langfuse preserves the exact ordering of the journal;
- storing full prompts without a retention policy.

## Future acceptance criteria

1. exporter disabled by default;
2. tests prove that export failures do not affect workers;
3. idempotency and checkpointing documented;
4. redaction verified by tests;
5. bounded retries;
6. basic metrics for backlog and failed export;
7. privacy and retention documentation;
8. ability to reconstruct a historical view without depending on it for control.
