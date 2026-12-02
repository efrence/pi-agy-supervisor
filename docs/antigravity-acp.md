# Antigravity y ACP

## Principio de integración

Los workers se ejecutan con el harness oficial de Antigravity:

```text
agy acp
```

No reimplementamos:

- agent loop;
- filesystem/shell/edit tools;
- permission engine;
- authentication;
- session persistence;
- model invocation;
- streaming/tool-call protocol interno.

El proyecto actúa como cliente ACP estable v1 usando `@agentclientprotocol/sdk`.

## Versiones verificadas

| Componente                 | Versión                         |
| -------------------------- | ------------------------------- |
| `agy`                      | 1.5.22                          |
| ACP protocol               | stable v1 (`protocolVersion=1`) |
| `@agentclientprotocol/sdk` | 2.12.0                          |
| `pi`                       | 1.7.0                           |

Las capacidades reales están en [`capability-matrix.md`](capability-matrix.md).

## Ciclo protocolar usado

1. spawn de `agy acp` con stdio pipes;
2. NDJSON stream del SDK;
3. `initialize` con client identity/capabilities;
4. `session/new` con `cwd` absoluto;
5. opcionalmente `session/set_config_option` para modelo;
6. `session/prompt`;
7. recepción de `session/update`;
8. respuesta a client-initiated permission/elicitation;
9. `session/cancel` cuando se solicita;
10. cierre del proceso cliente cuando termina el turno.

## Client capabilities anunciadas

El cliente actualmente anuncia:

- elicitation form support;
- session notices;
- plan support;
- sin fs server-side;
- sin terminal server-side;
- sin terminal auth.

Esto significa que Antigravity conserva la ejecución de tools. El cliente solo recibe/requests control protocolar.

## Config options de sesión

El probe real observó tres config options:

| id              | categoría     | ejemplos                                                                                             |
| --------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `model`         | model         | `gemini-3.1-pro`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, flashes |
| `thought_level` | thought_level | `low`, `high`                                                                                        |
| `mode`          | mode          | `default`, `accept-edits`, `plan`                                                                    |

Si el caller pide un modelo, `WorkerManager`:

1. busca option `category=model` o `id=model`;
2. valida que el valor esté entre los values anunciados;
3. llama `session/set_config_option`;
4. falla el worker si no puede aplicar lo pedido.

No intenta forzar valores custom que el harness no anuncia.

## Autenticación

`agy acp` requiere una auth mode soportada antes de `session/new`. Los métodos anunciados por el servidor real incluyen:

- `oauth-personal`;
- `oauth-business`;
- `gemini-api-key`;
- `agent-platform`.

El manager no elige ni persiste credenciales. Usa el entorno y settings que tú proporciones.

### Gemini API key / endpoint compatible

Para el modo directo Gemini API:

```bash
GEMINI_API_KEY=<key>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

y settings:

```json
{
  "modelProvider": "gemini"
}
```

Observaciones verificadas:

- `GOOGLE_GEMINI_BASE_URL` debe ser el root, sin `/v1beta`;
- `GEMINI_API_KEY` solo no basta;
- `agy acp` no acepta el flag root `--settings`;
- `agy acp --gemini-dir <dir>` sí permite settings aisladas.

## Settings aisladas por worker

`worker_spawn` acepta:

```json
{
  "settings": {
    "modelProvider": "gemini"
  }
}
```

El manager crea:

```text
.pi-agy-fusion/gemini/<workerId>/antigravity-cli/settings.json
```

con permisos `0600` y ejecuta:

```text
agy acp --gemini-dir .pi-agy-fusion/gemini/<workerId>
```

Esto evita mutar:

```text
~/.gemini/antigravity-cli/settings.json
```

Si ya tienes un directorio correctamente configurado, puedes pasar `geminiDir` en vez de `settings`.

## CLIProxy/OpenRouter

CLIProxyAPI puede exponer una superficie Gemini-compatible. En la máquina validada:

```text
http://127.0.0.1:8317
```

respondió rutas Gemini y un prompt ACP simple terminó correctamente usando la access key local como `GEMINI_API_KEY`.

Matiz importante:

- esto usa una función documentada de `agy` —endpoint Gemini-compatible—;
- la traducción Gemini→OpenAI/OpenRouter depende de CLIProxy;
- no es una promesa oficial de Google;
- el comportamiento de tool calling varía por upstream model;
- `customModelsConfig` no se expone correctamente en ACP como selector operativo en la versión probada;
- aliases CLIProxy son el workaround práctico cuando necesitas forzar un upstream exacto.

`upstreamProvider`/`upstreamModel` en `worker_spawn` son metadata no secreta. No cambian routing ni auth.

## Steering

ACP permite enviar `session/prompt` adicional a la misma sesión. El manager implementa eso como steering.

No afirmamos que sea:

- pausa;
- interrupción inmediata de tool;
- rewind;
- edición del prompt original;
- garantía de que el modelo obedezca antes de terminar.

La semántica real depende del harness/modelo y está pendiente de validación en una turn larga.

## Cancelación

`session/cancel` cancela el turno actual. En el probe real terminó con:

```text
stopReason=cancelled
```

Cancelación no implica:

- borrar workspace;
- borrar journal;
- destruir la conversación;
- cerrar una sesión persistente;
- revertir cambios ya hechos por tools.

## Resume/load/list/close

`session/list` está soportado en el probe real dentro del mismo proceso.

`session/resume`, `session/load` y `session/close` no se exponen como flujo confiable todavía porque falta validar:

- si persisten después de terminar el proceso;
- si requieren el mismo server process;
- qué historial devuelven;
- qué ocurre con requests y tools pendientes;
- cómo se correlacionan con el journal local.

## Errores protocolares

El cliente aplica timeouts cooperativos usando cancellation signals de ACP. Un timeout no debe interpretarse automáticamente como worker failed permanentemente; se traduce según el caso:

- initialize/session new: normalmente worker failed;
- prompt terminado con excepción: worker failed salvo cancelación explícita;
- conexión cerrada inesperadamente: disconnected.

## Lo que no debe asumirse

- que todos los modelos visibles en Antigravity Desktop estén disponibles para cualquier cliente ACP;
- que un selector de modelo expuesto sea el upstream real;
- que quietud signifique fallo;
- que una sesión pueda reanudarse tras restart sin validación;
- que tool updates contengan tokens/costes/razonamiento oculto.
