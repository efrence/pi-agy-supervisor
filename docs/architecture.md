# Arquitectura

## Vista general

```mermaid
flowchart TD
    User["Usuario"] <-->|"Pi TUI"| Pi["Pi supervisor"]
    Pi <-->|"worker_* tools"| Ext["pi-extension"]
    Ext <-->|"casos de uso"| App["WorkerManager\napplication service"]
    App <-->|"estado y eventos"| Store["WorkerStore\njournal + snapshot"]
    App <-->|"workspace"| Git["GitWorktreeManager"]
    App <-->|"ACP stable v1"| Acp["AcpWorkerClient"]
    Acp <-->|"stdio ndjson"| Agy["agy acp\nAntigravity oficial"]
    Agy -->|"Gemini-compatible API"| Endpoint["Gemini API / CLIProxy / otro endpoint"]
```

Pi nunca se conecta directamente al stdio del worker. La propiedad de la conexión es única: `WorkerManager` a través de `AcpWorkerClient`.

## Flujo de spawn

1. `worker_spawn` valida argumentos en Pi.
2. `WorkerManager.spawnWorker` registra el Worker en el journal con estado `queued`.
3. La cola asigna un slot según `maxConcurrentWorkers`.
4. Se prepara el workspace:
   - `existing`: usar cwd explícito;
   - `git-worktree`: crear branch/worktree determinista.
5. Se preparan settings aisladas si se proporcionaron.
6. Se arranca `agy acp`.
7. `initialize` valida protocolo y capabilities.
8. `session/new` crea la sesión con cwd absoluto.
9. Si se pidió `model`, se aplica mediante `session/set_config_option` solo si el valor está anunciado.
10. `session/prompt` envía la tarea inicial.
11. Las updates ACP se convierten en `acp_update` journal events.
12. El stop reason terminal se traduce a completed/cancelled/failed.

## Flujo de permission/elicitation

```mermaid
sequenceDiagram
    participant Agy as agy acp
    participant Acp as AcpWorkerClient
    participant Mgr as WorkerManager
    participant Store as WorkerStore
    participant Pi as Pi supervisor

    Agy->>Acp: session/request_permission o elicitation/create
    Acp->>Mgr: handler
    Mgr->>Store: acp_request_opened
    Store-->>Pi: evento local / notificación compacta
    Mgr-->>Agy: request permanece abierta
    Pi->>Mgr: worker_respond(workerId,requestId,...)
    Mgr->>Store: acp_request_closed
    Mgr-->>Agy: response ACP
```

Invariante: si el runtime muere antes de responder, el request se invalida. Nunca se responde una request de un `runtimeId` viejo después de restart.

## Propiedad del estado

| Dato                              | Fuente autoritativa                          |
| --------------------------------- | -------------------------------------------- |
| estado operativo actual           | materialización del journal en `WorkerStore` |
| ejecución real de este proceso Pi | runtime en memoria de `WorkerManager`        |
| historial local recuperable       | `events.jsonl`                               |
| consulta rápida tras restart      | `snapshot.json` + replay del journal         |
| historial Langfuse futuro         | sistema externo, nunca control en vivo       |

Después de reiniciar Pi, la combinación es deliberadamente conservadora: podemos mostrar lo registrado, pero no sabemos si un proceso externo siguió ejecutando. Por eso el estado activo persistido pasa a `disconnected` hasta que exista un mecanismo validado de reattach/resume.

## Contexto del supervisor

Hay dos canales diferentes:

1. **UI/local:** puede recibir muchos eventos y renderizarlos sin costo de contexto.
2. **modelo supervisor:** recibe notificaciones compactas o resultados explícitos de tools.

`worker_activity` devuelve eventos crudos/semicrudos y por tanto sí entra al contexto. Tiene `limit` máximo 100 y cursor `since_sequence`. El caller debe usar límites pequeños.

## Concurrencia

`maxConcurrentWorkers` controla cuántos runtimes se inician. Los demás permanecen `queued`. El contador usa runtimes en memoria, no solo estados persistidos, para evitar iniciar demasiados procesos durante transiciones.

La cancelación de un worker todavía en cola lo marca cancelado sin lanzar proceso. La cancelación activa usa `session/cancel`.

## Fallos esperados

| Fallo                       | Comportamiento                                                 |
| --------------------------- | -------------------------------------------------------------- |
| `agy` no existe             | worker `failed` con error de arranque/initialize               |
| auth incorrecta             | `session/new` falla y worker `failed`                          |
| proceso ACP muere           | worker activo `disconnected`, requests invalidados             |
| respuesta a request stale   | error explícito                                                |
| worktree path/branch existe | fallo sin borrar ni reutilizar                                 |
| journal corrupto parcial    | líneas inválidas contadas/omitidas, snapshot sigue recuperable |
| supervisor restart          | journal visible, runtime unknown `disconnected`                |

## Separación de configuración

Hay tres niveles que no deben mezclarse:

1. **Pi supervisor:** provider/modelo de Pi.
2. **Antigravity worker:** auth/settings/endpoint oficial de `agy`.
3. **Upstream metadata:** etiquetas no operativas para explicar qué backend puede estar detrás de un endpoint.

## Diseño de extensibilidad

El sistema está preparado para añadir Langfuse sin tocar el control de workers:

- `WorkerStore` ya emite eventos ordenados;
- `WorkerManager` no depende de telemetría;
- los eventos tienen ids estables por worker y sequence;
- `upstream` metadata ya está separada de launch operational config.

La integración debe consumir el journal/cola de forma asíncrona e idempotente.
