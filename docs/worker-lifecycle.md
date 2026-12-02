# Worker lifecycle

## Estados

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> starting
    starting --> running
    running --> waiting_permission
    running --> waiting_input
    waiting_permission --> running
    waiting_input --> running
    queued --> cancelled
    running --> completed
    running --> failed
    running --> cancelled
    waiting_permission --> cancelled
    waiting_input --> cancelled
    queued --> disconnected
    starting --> disconnected
    running --> disconnected
    waiting_permission --> disconnected
    waiting_input --> disconnected
```

`disconnected` no significa necesariamente que el worker murió. Significa que este supervisor ya no tiene un runtime vivo que pueda probar su estado.

## Identidad

Cada worker tiene:

- `workerId`: identidad local estable;
- `taskId`: unidad de negocio/delegación;
- `piSessionId`: sesión supervisora opcional;
- `acpSessionId`: sesión protocolar cuando existe;
- `runtimeId`: instancia viva concreta del proceso/cliente.

`runtimeId` es fundamental para requests: un `requestId` solo puede responderse si pertenece al runtime actual.

## Spawn

`worker_spawn` hace dos cosas separadas:

1. registra el worker en el journal como `queued` y devuelve rápido;
2. permite que la cola lo arranque cuando haya slot.

Esto evita que el supervisor quede bloqueado esperando inicialización de proceso/modelo.

## Running

El estado `running` indica que el runtime está vivo y no hay request abierta. No implica que el modelo esté produciendo tokens en ese instante; puede estar ejecutando una tool silenciosa.

## Waiting states

### `waiting_permission`

Se activa cuando ACP llama al cliente con permission request. Se guarda:

- `requestId`;
- `workerId`;
- `runtimeId`;
- `acpSessionId`;
- summary;
- options ofrecidas;
- details acotados del request.

El request permanece abierto hasta que:

- supervisor/human policy lo responde;
- se cancela;
- runtime termina y lo invalida.

### `waiting_input`

Se activa para elicitation/question. El response usa las acciones del protocolo (`accept`, `decline`, `cancel`) y opcionalmente contenido de formulario.

## Respond

`worker_respond` valida:

- worker existe;
- request existe;
- request sigue `open`;
- request pertenece al runtime vivo actual;
- permission option está entre las opciones ofrecidas.

Errores esperados:

- request inexistente;
- request ya cerrado;
- runtime stale;
- option inválida.

## Steering

`worker_steer` envía otro `session/prompt` a la misma sesión activa.

No altera el prompt original ni reemplaza cancelación. Puede coexistir con el turno actual según semántica ACP/harness. Se registra `worker_steered`; si el request falla, `worker_steer_failed`.

## Cancelación

`worker_cancel` tiene dos comportamientos:

- queued: quita de la cola y marca `cancelled`;
- activo: envía `session/cancel` y registra `worker_cancel_sent`.

El estado terminal se confirma cuando el prompt devuelve `stopReason=cancelled` o el runtime termina coherentemente.

## Completion

`completed` se usa solo para `stopReason=end_turn`. El resultado incluye texto de chunks observados, acotado en memoria. No se inventan campos como coste/tokens si ACP no los expone.

## Failure

`failed` representa fallo de arranque/auth/prompt o un stop reason no terminal esperado. El error incluye mensaje/código/stack limitado cuando existe.

## Disconnected y restart

Antes de usar un journal restaurado, `reconcile()` recorre workers activos:

- invalida requests abiertos;
- marca `disconnected`;
- registra `worker_reconciled`.

Esto evita responder requests antiguos que podrían pertenecer a un proceso muerto o desconocido.

## Inactividad

La extensión emite `inactivity_suspected` cuando un worker activo no tiene actividad por un umbral. Es una sospecha operativa, no un estado de dominio.

Razón: una tool legítima puede tardar minutos sin emitir updates.

## Cleanup

El cierre del runtime libera proceso/cliente. No borra:

- journal;
- worktree;
- archivos producidos;
- branch git;
- identificadores de sesión.

La destrucción de conversaciones ACP (`session/delete`/`close`) queda para una política posterior validada.
