# Persistencia y recuperación

## Objetivo

El journal local permite responder:

- qué workers existen/existieron;
- en qué estado quedaron registrados;
- qué events ocurrieron y en qué orden;
- qué requests estaban abiertos/resueltos;
- qué workspace y launch metadata se usaron;
- qué pasó antes de un restart/crash.

No intenta demostrar qué siguió ejecutándose fuera del supervisor después de perder el runtime.

## Archivos

Por defecto, bajo el cwd de Pi:

```text
.pi-agy-fusion/
  events.jsonl
  snapshot.json
  gemini/
    <workerId>/
      antigravity-cli/
        settings.json
```

`.pi-agy-fusion/` está ignorado por git.

## Event journal

Cada línea de `events.jsonl` es un evento JSON independiente:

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

Invariantes:

- `sequence` positivo y monótono por worker;
- append-only: no se reescriben eventos previos;
- eventos desconocidos se conservan como datos forward-compatible;
- líneas corruptas se cuentan como inválidas durante carga y no detienen todo el recovery.

## Tipos de eventos principales

| Evento                                   | Significado                                             |
| ---------------------------------------- | ------------------------------------------------------- |
| `worker_registered`                      | creación del agregado                                   |
| `worker_status_changed`                  | transición explícita de estado                          |
| `worker_patch`                           | actualización de metadata/workspace/launch/capabilities |
| `acp_initialized`                        | initialize response redacted/estructural                |
| `acp_session_started`                    | sesión ACP creada y config options                      |
| `acp_config_applied`                     | config option aplicada                                  |
| `acp_update`                             | notification ACP persistida                             |
| `acp_prompt_finished`                    | respuesta terminal del prompt                           |
| `acp_request_opened`                     | permission/elicitation abierta                          |
| `acp_request_closed`                     | resolución/cancel/invalidación                          |
| `worker_steered` / `worker_steer_failed` | steering enviado/fallido                                |
| `worker_cancel_sent`                     | cancellation enviada                                    |
| `worker_completed`                       | `end_turn` aceptado como completion                     |
| `worker_failed`                          | fallo terminal                                          |
| `worker_cancelled`                       | cancelación terminal                                    |
| `worker_disconnected`                    | runtime perdido/desconocido                             |
| `worker_reconciled`                      | restart reconciliation aplicada                         |
| `worker_runtime_closed`                  | cleanup local terminado                                 |

## Snapshot

`snapshot.json` acelera recovery. No reemplaza al journal.

En `init()`:

1. se lee snapshot si existe;
2. se lee todo `events.jsonl`;
3. se aplican eventos en orden;
4. se corrige `eventSequence` al máximo observado;
5. se escribe snapshot actualizado.

Si el snapshot es viejo o corrupto, el journal sigue mandando.

## Escritura y ordering

`WorkerStore` serializa escrituras mediante una cola en memoria. Así se evita que dos operaciones concurrentes asignen el mismo sequence o intercalen parcialmente eventos.

Los listeners reciben eventos después de aplicar el reducer.

## Reconciliación

El recovery correcto no consiste en “volver a conectar” automáticamente. En este corte, el sistema es conservador:

- estado registrado visible inmediatamente;
- ejecución viva desconocida;
- active workers pasan a `disconnected`;
- requests abiertos pasan a `invalidated`;
- no se permite responder stale requests.

## Validación externa

La utilidad Python valida integridad estructural sin Node:

```bash
uv run python/journal_verify.py .pi-agy-fusion/events.jsonl
```

Comprueba:

- JSON válido por línea;
- ids/timestamps/type presentes;
- sequence positivo;
- sequence monótono por worker.

Fixture incluido:

```bash
uv run python/journal_verify.py tests/fixtures/events.jsonl
```

## Redacción y secretos

El journal puede contener:

- prompts de worker;
- resúmenes de permission requests;
- ACP updates/tool payload según emita el harness;
- paths de workspace;
- config options y metadata de launch.

No debe contener:

- `GEMINI_API_KEY`;
- access keys CLIProxy/OpenRouter;
- OAuth tokens;
- settings secretas.

El sistema registra únicamente hechos no secretos como:

- `hasGeminiApiKey: boolean`;
- `geminiBaseUrlHost`;
- `envKeys`;
- `settingsKeys`.

Aun así, prompts y tool payloads pueden contener secretos si el usuario los incluye. Ver [`security.md`](security.md).

## Limitaciones actuales

- no hay compaction/truncation del JSONL histórico;
- el snapshot es una optimización simple, no una base de datos;
- no existe reattach validado a procesos `agy` sobrevivientes;
- exportación Langfuse aún no consume este journal.
