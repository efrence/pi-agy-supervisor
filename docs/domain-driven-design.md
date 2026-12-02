# Domain-Driven Design

Este proyecto usa Domain-Driven Design (DDD) de forma pragmática. El objetivo no es crear capas por ceremonia, sino proteger tres invariantes:

1. el control de workers es una decisión del dominio/aplicación, no del protocolo;
2. ACP, git, procesos y archivos son detalles de infraestructura reemplazables;
3. Pi es una interfaz supervisora, no el dueño del estado de workers.

## Lenguaje ubicuo

| Término           | Significado en este proyecto                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| Supervisor        | Agente principal ejecutado por Pi. Delega y observa, pero no ejecuta el worker loop.                                |
| Worker            | Una unidad independiente de trabajo, identificada por `workerId`, normalmente asociada a una sesión ACP.            |
| ACP session       | Sesión protocolar creada con `session/new` dentro de un proceso `agy acp`.                                          |
| Runtime           | Proceso/cliente ACP vivo que actualmente controla una sesión. No sobrevive automáticamente a Pi.                    |
| Pending request   | Permission request o elicitation abierta, identificada por `requestId` y ligada a un `runtimeId`.                   |
| Steering          | Envío de un prompt adicional a una sesión activa. No promete pausa ni interrupción inmediata.                       |
| Cancellation      | `session/cancel` del turno actual. No significa borrar la conversación ni el workspace.                             |
| Journal           | Registro append-only de eventos operativos usado como fuente de verdad local.                                       |
| Reconciliation    | Proceso posterior a arranque/restart que marca ejecución desconocida como `disconnected` e invalida requests stale. |
| Workspace         | Directorio donde trabaja el worker: existente o git worktree.                                                       |
| Capability        | Operación que puede estar soportada, no soportada o no verificada para el runtime real.                             |
| Upstream metadata | Información no operativa y no secreta sobre provider/modelo final, útil para telemetría.                            |

## Bounded contexts

### Worker Orchestration

Código:

```text
packages/core/src/domain/worker
packages/core/src/application
```

Responsabilidades:

- definir el agregado `WorkerRecord`;
- representar lifecycle, capabilities, requests, resultado y workspace como conceptos de negocio;
- coordinar casos de uso: spawn, steer, cancel, respond, reconcile, list, read activity.

No responsabilidades:

- serialización JSON-RPC;
- spawning de procesos;
- UI de Pi;
- exportación a Langfuse.

### ACP Infrastructure

Código:

```text
packages/core/src/infrastructure/acp
```

Responsabilidades:

- iniciar y cerrar procesos `agy acp`;
- traducir llamadas del application service a ACP estable v1;
- recibir notifications y client requests;
- ofrecer un simulador en proceso para tests deterministas.

No responsabilidades:

- decidir si un worker debe cancelarse;
- decidir políticas de permisos;
- persistir estado.

### Persistence Infrastructure

Código:

```text
packages/core/src/infrastructure/persistence
```

Responsabilidades:

- append-only JSONL;
- snapshots recuperables;
- replay ordenado;
- reducción de eventos a estado actual;
- validación estructural de eventos.

No responsabilidades:

- saber si un request sigue vivo en el runtime;
- decidir si un modelo es compatible;
- exportar telemetría.

### Workspace Infrastructure

Código:

```text
packages/core/src/infrastructure/workspace
```

Responsabilidades:

- crear git worktrees aislados;
- validar base refs;
- fallar ante colisiones en lugar de borrar o reutilizar.

No responsabilidades:

- limpiar worktrees;
- hacer commits o pushes;
- decidir si dos tareas semánticamente colisionan más allá de path/branch.

### Supervisor Interface

Código:

```text
packages/pi-extension/src
```

Responsabilidades:

- exponer casos de uso como tools Pi;
- emitir notificaciones compactas;
- mantener actividad detallada fuera del contexto salvo consulta explícita;
- proveer comando `/agy-workers`.

### Capability Validation

Código:

```text
packages/capability-probe/src
```

Responsabilidades:

- medir capacidades del mock y del `agy acp` real;
- producir evidencia redacted;
- impedir que la arquitectura asuma capacidades no verificadas.

## Agregados

### Worker aggregate

`WorkerRecord` es la raíz del agregado Worker. Contiene o referencia:

- identidad: `workerId`, `taskId`, `parentTaskId`, `piSessionId`, `acpSessionId`;
- assignment: `prompt`, `title`, `workspace`, `launch`;
- lifecycle: `status`, timestamps, `eventSequence`, `runtimeId`;
- interacción: `pendingRequests`, `capabilities`;
- outcome: `result`, `error`, `artifacts`;
- extensibilidad no secreta: `metadata`.

Invariantes:

- `workerId` nunca se reutiliza;
- `eventSequence` es monótono por worker;
- solo requests `open` del runtime actual pueden resolverse;
- un worker terminal no vuelve a activo por replay;
- un worker activo sin runtime tras reconciliación queda `disconnected`;
- launch metadata no incluye valores secretos.

### Worker Event journal

Los `WorkerEvent` no forman un agregado mutable separado. Son la historia append-only que materializa el agregado. La escritura correcta es:

1. construir evento con siguiente sequence por worker;
2. append JSONL;
3. aplicar reducer en memoria;
4. publicar a listeners;
5. snapshot como optimización de recuperación.

## Repositorio y application service

`WorkerStore` es el repositorio/persistence adapter. No expone SQL ni archivos al dominio; expone operaciones significativas:

- `registerWorker`
- `setStatus`
- `patchWorker`
- `openRequest`
- `closeRequest`
- `appendAcpUpdate`
- `recordEvent`
- `markDisconnected`

`WorkerManager` es el application service. Coordina:

- cola/concurrencia;
- workspace allocation;
- settings isolation;
- proceso ACP;
- requests entrantes;
- comandos del supervisor;
- reconciliación.

## Dependencias permitidas

```text
domain ───────────────┐
                      │
application ──────────┤ usa interfaces/contratos del dominio
                      │
infrastructure ───────┘ implementa detalles técnicos y es coordinada por application

pi-extension ── usa la API pública de core
capability-probe ── usa la API pública de core
```

Reglas prácticas:

- `domain` no importa `@agentclientprotocol/sdk`;
- `application` puede conocer operaciones/tipos protocolares de ACP porque controlar sesiones es su caso de uso, pero no debe manejar stdio ni construir transportes;
- `domain` no importa el SDK ACP; la capa `application` puede usar tipos protocolares como contratos de caso de uso, pero solo `infrastructure/acp` crea conexiones/transportes del SDK;
- solo `infrastructure/persistence` escribe `events.jsonl`/`snapshot.json`;
- `pi-extension` nunca lee el journal directamente.

## Política anti-overengineering

DDD aquí no implica:

- interfaces vacías para cada clase;
- dependency injection frameworks;
- event sourcing distribuido;
- sagas ni message bus externo;
- separar cada value object en un archivo.

Sí implica:

- nombres del lenguaje de negocio;
- ownership claro de invariantes;
- infra reemplazable/testeable;
- tests de aplicación sin proceso real;
- documentación de capacidades no verificadas.

## Extensiones futuras esperadas

### Langfuse Telemetry context

Debe entrar como bounded context separado:

```text
packages/core/src/application/telemetry-exporter.ts   # caso de uso/cola, si hace falta
packages/core/src/infrastructure/langfuse/            # adapter SDK/CLI/API
```

Regla invariante: telemetry failure nunca cambia `WorkerStatus` ni bloquea permission/steering/cancel.

### Worker UI context

El viewer rico de Pi puede crecer dentro de `pi-extension` o separarse en `packages/worker-ui`, pero seguirá siendo interfaz, no fuente de verdad.
