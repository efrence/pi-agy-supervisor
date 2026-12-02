# Matriz de capacidades y estado de validación

Fecha: 2026-12-02  
Alcance: fases 0–4 de `pi-agy-langfuse-implementation-plan.md`.

Esta matriz distingue evidencia real del comportamiento implementado y probado con simulador. No conviertas una fila `unverified` en una promesa arquitectónica.

## Versiones usadas en validación

| Componente                 | Versión                         |
| -------------------------- | ------------------------------- |
| Node.js                    | 22.23.5 (`>=22.19.0` requerido) |
| Pi                         | 1.7.0                           |
| Antigravity CLI            | 1.5.22                          |
| `@agentclientprotocol/sdk` | 2.12.0                          |
| Vite+ / Vite               | 1.8.0 / 8.3.8                   |
| CLIProxyAPI                | 8.0.45                          |
| pnpm                       | workspace 10.x                  |

## Resultados reales con `agy acp`

El probe real se ejecutó contra el servidor oficial `agy acp` usando:

- `modelProvider: "gemini"` materializado en un Gemini dir temporal aislado;
- `agy acp --gemini-dir <dir-aislado>`, sin mutar el HOME real;
- `GEMINI_API_KEY` con la access key local de CLIProxy solo en memoria;
- `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317`, sin sufijo `/v1beta`.

No se escribieron valores de credenciales al journal, repositorio ni reporte del probe.

| Capacidad                                 | Estado                                           | Evidencia / caveat                                                                                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ACP initialize                            | soportado                                        | `protocolVersion=1`; agente `Antigravity ACP Server` 1.5.22                                                                                                                                                                             |
| `session/new`                             | soportado                                        | sesión creada; 3 config options anunciadas (`model`, `thought_level`, `mode`)                                                                                                                                                           |
| prompt textual                            | soportado                                        | terminó con `stopReason=end_turn`                                                                                                                                                                                                       |
| streaming session updates                 | soportado                                        | 3 update notifications en probe simple                                                                                                                                                                                                  |
| `session/cancel`                          | soportado                                        | cancelación aceptada y prompt terminó con `stopReason=cancelled`                                                                                                                                                                        |
| `session/list`                            | soportado                                        | 2 sesiones devueltas dentro del proceso probe                                                                                                                                                                                           |
| config option de modelo                   | shape soportado                                  | values incluyeron `gemini-3.1-pro`, Gemini 4 y flashes Gemini 3.x                                                                                                                                                                       |
| permission requests                       | soportado                                        | scenario probe real: `write_file` disparó permission request con options; al aprobar, el worker continuó y escribió el archivo (ernie free vía alias, costo $0)                                                                         |
| elicitation/questions                     | soportado                                        | scenario probe real: request de elicitation con form schema (`oneOf` de opciones) recibido y respondido; el worker continuó con la elección                                                                                             |
| steering mid-turn                         | soportado con semántica de cola, no interrupción | evidencia real: el segundo `session/prompt` se acepta mid-turn, pero el primer prompt corrió hasta el final (contó hasta 1000) antes de procesar el steer. NO interrumpe la generación en curso                                         |
| `session/resume` / `session/load`         | aceptado, continuidad de contexto NO verificada  | cross-process resume aceptado y `session/list` incluye la sesión; pero el follow-up no recordó el codeword del turno original (`codewordRecalled=false`). Trátalo como sesión fresca con historial parcial o nulo hasta nueva evidencia |
| dos workers independientes                | soportado en harness real                        | concurrencia same-process y two-process verificada con scenario probes reales                                                                                                                                                           |
| tool calling complejo / contextos grandes | no verificado                                    | depende del upstream model; ernie-5.5-flash-preview ejecutó `write_file` correctamente en probes                                                                                                                                        |

## Scenario suite real (2026-12-02, fase 3)

Suite ejecutada con `pnpm --filter @pi-agy-fusion/capability-probe` comando `scenarios`, usando el alias `gemini-4-neon` → `baidu/ernie-5.5-flash-preview:free` (OpenRouter, costo $0, contexto 1M, tools soportados). Reporte en `/tmp/pi-agy-scenario-report-*.json`.

Hallazgos que cambian decisiones de diseño:

1. **Steering es cola, no interrupción.** El harness acepta el prompt mid-turn sin error, pero no interrumpe la generación actual. La UI y las notificaciones no deben prometer "redirect in-flight"; el lenguaje correcto es "queue guidance for the next decision point".
2. **Resume cross-process no restaura memoria de forma confiable** con este upstream. El supervisor no debe asumir continuidad de contexto tras restart del proceso agy; el journal local de pi-agy-fusion sigue siendo la fuente de verdad para reconstruir estado.
3. **Permisos y elicitation fluyen end-to-end** con modelo real económico: la UI de acciones (fase 3) es viable tal como se diseñó.

## Observaciones CLIProxy/OpenRouter

CLIProxyAPI expone una superficie Gemini-compatible `/v1beta` y puede traducir modelos respaldados por OpenRouter. Un prompt ACP simple real terminó correctamente mediante la instancia normal del usuario incluso sin cambios permanentes de alias.

Eso no debe generalizarse demasiado: una prueba pequeña separada de escritura de archivo no emitió tool call en una corrida, y el comportamiento de tools depende del upstream model.

Un spike aislado anterior con CLIProxy temporal en `:8318` validó el camino más fuerte:

- `x-ai/grok-4.7` respaldado por OpenRouter se expuso mediante aliases Gemini-compatible;
- `agy acp` completó `initialize`, `session/new`, `session/prompt`, streaming tool-call updates y creó `hello-acp.txt` con contenido exacto `ok`;
- entries actuales de `customModelsConfig` no fueron aceptados mediante `session/set_config_option`;
- los aliases siguen siendo el workaround práctico cuando hay que forzar un upstream exacto.

Por tanto, aliases deben tratarse como configuración robusta cuando se requiera routing upstream exacto o tool use fuerte. El worker manager no los exige arquitectónicamente.

## Settings aisladas de Antigravity

`GEMINI_API_KEY` solo no fue suficiente: `session/new` devolvió `Authentication required` hasta que `modelProvider: "gemini"` estuvo presente en settings de Antigravity.

ACP no expone el flag root `--settings`, pero `agy acp --gemini-dir` sí funciona. Por eso el worker manager soporta aislamiento por worker:

```json
{
  "settings": {
    "modelProvider": "gemini"
  }
}
```

Materializa únicamente esas settings no secretas en:

```text
.pi-agy-fusion/gemini/<workerId>/antigravity-cli/settings.json
```

con modo `0600`, pasa `--gemini-dir` y nunca muta `~/.gemini`. Los valores de credenciales siguen siendo variables de entorno y no se journalizan.

## Validación determinista local

Cubierto por Vitest usando el simulador ACP en proceso:

- ordering, persistencia y replay del journal;
- worker completion y captura de resultado;
- permission request pendiente y resolución;
- cancelación mediante `session/cancel`;
- steering como `session/prompt` adicional;
- restart/reconciliation invalidando stale requests y marcando ejecución desconocida como disconnected;
- aplicación de modelo de sesión;
- concurrencia de dos workers identificados independientemente;
- materialización aislada de Gemini settings por worker;
- `--gemini-dir` explícito;
- rechazo de settings secret-looking;
- git worktree como workspace default;
- creación de git worktree y rechazo de colisiones.

Comandos actuales:

```bash
pnpm check
pnpm test
pnpm build
pnpm probe:mock
uv run python/journal_verify.py tests/fixtures/events.jsonl
```

Todos pasan en la validación local final descrita en [`validation.md`](validation.md).
