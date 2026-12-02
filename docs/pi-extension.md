# Extensión Pi

## Rol

`packages/pi-extension` es la interfaz supervisora. No ejecuta trabajo del worker ni mantiene una copia independiente del estado. Crea un `WorkerManager` singleton y expone los casos de uso como tools Pi.

Archivo principal:

```text
packages/pi-extension/src/index.ts
```

## Carga

Desarrollo local:

```bash
pi -e ./packages/pi-extension/src/index.ts
```

Instalación local gestionada por Pi:

```bash
pi install ./packages/pi-extension -l
```

Ejecuta `pnpm build` antes de cargarla porque `pi-extension` consume la API publicada de `@pi-agy-fusion/core` desde `dist`.

## Tools expuestas

### `worker_spawn`

Crea un worker en cola y devuelve rápido.

Parámetros principales:

| Campo                                | Tipo                        | Descripción                                                                                                       |
| ------------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `prompt`                             | string, obligatorio         | instrucción inicial del worker                                                                                    |
| `title`                              | string                      | etiqueta humana                                                                                                   |
| `taskId`                             | string                      | identidad de negocio; se genera si se omite                                                                       |
| `parentTaskId`                       | string                      | relación de delegación                                                                                            |
| `cwd`                                | string                      | cwd inicial; default cwd de Pi. Con `existing` es el workspace final; con `git-worktree` sirve como repo fallback |
| `repoRoot`                           | string                      | repo explícito para worktree                                                                                      |
| `workspacePolicy`                    | `git-worktree` / `existing` | default `git-worktree`                                                                                            |
| `baseRef`                            | string                      | default `HEAD`                                                                                                    |
| `model`                              | string                      | selector exacto visible en config options ACP; si se omite se usa el default de `agy`                             |
| `command`                            | string                      | ejecutable Antigravity; default `agy`                                                                             |
| `settings`                           | object                      | settings aisladas no secretas                                                                                     |
| `geminiDir`                          | string                      | Gemini dir existente ya preparado                                                                                 |
| `geminiBaseUrl`                      | string                      | endpoint Gemini-compatible root para este worker                                                                  |
| `upstreamProvider` / `upstreamModel` | string                      | metadata no operativa ni secreta                                                                                  |

Resultado inicial: ids, estado y resumen. No espera a que termine la tarea.

Las claves de `settings` que parezcan secretas (`apiKey`, `token`, `password`, `credential`, etc.) se rechazan; las credenciales deben entrar por el entorno del proceso. La concurrencia no es un parámetro por worker: configúrala con `PI_AGY_MAX_CONCURRENT_WORKERS` antes de arrancar Pi.

### `worker_list`

Devuelve roster compacto:

- id;
- estado;
- título;
- workspace path/branch;
- sesión ACP si existe;
- conteo de requests abiertos.

No incluye transcript ni resultado completo.

### `worker_status`

Devuelve el estado actual persistido/materializado y metadata relevante. Útil antes de responder requests o leer resultados.

### `worker_result`

Devuelve el resultado terminal si existe. Si no existe, devuelve estado actual y error/requests relevantes. No bloquea hasta completion.

### `worker_activity`

Devuelve eventos del journal local para un worker.

Parámetros:

- `worker_id`;
- `limit` default 20, máximo 100;
- `since_sequence` cursor explícito.

Advertencia: el retorno de una tool entra al contexto del modelo supervisor. Usa límites pequeños y solicita rangos solo cuando necesites diagnosticar.

### `worker_steer`

Envía un prompt adicional a una sesión activa. No interrumpe inmediatamente herramientas ni reescribe el prompt original.

### `worker_cancel`

Cancela un worker queued o activo. No elimina workspace ni journal.

### `worker_respond`

Responde requests abiertas.

Para seleccionar una permission option:

```json
{
  "worker_id": "wrk-...",
  "request_id": "req-...",
  "permission_option_id": "allow-once"
}
```

Para cancelar una permission request:

```json
{
  "worker_id": "wrk-...",
  "request_id": "req-...",
  "cancel_permission": true
}
```

Para aceptar una elicitation con contenido de formulario:

```json
{
  "worker_id": "wrk-...",
  "request_id": "req-...",
  "elicitation_action": "accept",
  "elicitation_content": {
    "answer": "..."
  }
}
```

También puede usarse `elicitation_action: "decline"` o `"cancel"`.

El servidor valida runtime actual y option id.

## Comando `/agy-workers`

Muestra un roster compacto sin inyectar eventos detallados al contexto. Está pensado para inspección humana rápida.

## Notificaciones

La extensión emite notificaciones mínimas para eventos accionables:

- completion/failure/cancellation;
- disconnection;
- permission/elicitation abierta;
- sospecha de inactividad.

No envía cada chunk de texto ni cada tool update al modelo.

## Aislamiento de contexto

Diseño deliberado:

```text
evento ACP → journal/UI local
                 ↘ no entra automáticamente al contexto

supervisor explícito → worker_activity → contexto
```

Esto evita que un supervisor de contexto pequeño se ahogue con transcripts y outputs de workers. Si se implementa un resumidor, debe ser una política explícita con prompts/truncation deterministas, no una fuga accidental de stdout completo.

## Inactivity monitor

Cada 30 segundos la extensión revisa actividad y marca sospecha cuando supera 5 minutos sin actividad registrada. No llama `fail` ni `cancel` automáticamente porque:

- algunas herramientas no emiten updates mientras corren;
- un modelo puede tardar en responder;
- no queremos falsos positivos operativos.

## Errores de tools

Los errores devueltos a Pi son strings/estructuras compactas. No exponen stack traces completos al modelo salvo que sean necesarios para diagnóstico y estén acotados.

## Relación con Pi providers

El supervisor Pi puede usar Anthropic, OpenRouter, Gemini u otro provider soportado por Pi. Eso no determina el runtime de workers. No hay sincronización mágica de API keys entre ambos.

## Decisiones pendientes para una UI rica

No implementado todavía:

- diff viewer por worker;
- tool-call tree;
- interactive permission prompt nativo de Pi;
- reattach/resume;
- paginación visual del journal;
- filtrado por event type.

Estas piezas pueden construirse sobre el mismo journal y `WorkerManager` sin cambiar el dominio.
