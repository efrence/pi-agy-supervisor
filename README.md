# pi-agy-fusion

Supervisor en [Pi](https://github.com/earendil-works/pi) que delega trabajo de implementación a workers independientes ejecutados por el harness oficial de Antigravity mediante `agy acp` y el Agent Client Protocol (ACP).

Las fases 0–4 están implementadas: base operativa (identidad estable, control de sesiones ACP, journal recuperable, permisos/preguntas accionables, steering, cancelación, workspaces aislados), UI en vivo dentro de Pi (roster, visor de actividad, composer de steering) y exportación OTLP a Langfuse validada contra cloud real. La matriz de capacidades registra evidencia de probes contra el harness real.

> Estado: validado con harness real y exportación Langfuse end-to-end contra cloud. Los comportamientos dependientes de modelo/harness tienen evidencia registrada en [`docs/capability-matrix.md`](docs/capability-matrix.md) — léela antes de asumir semántica de steering o resume.

## Principios arquitectónicos

1. **Pi es el supervisor.** El modelo principal vive en Pi y solo recibe notificaciones compactas o detalles que solicita explícitamente.
2. **Antigravity sigue siendo el worker runtime.** No reimplementamos su agent loop, tools, permisos ni autenticación.
3. **El journal local es la fuente operativa de verdad.** Langfuse será histórico/telemetría, nunca el mecanismo de control en vivo.
4. **Nada de actividad detallada entra automáticamente al contexto del supervisor.** `worker_activity` es explícita, paginada y acotada.
5. **Los requests stale no se responden.** Después de restart/disconnect se invalidan y se marcan como desconectados.
6. **Sin mutación oculta del entorno del usuario.** Las settings de Antigravity pueden materializarse por worker con `--gemini-dir` aislado.
7. **Sin borrado automático de workspaces.** Los worktrees se crean de forma determinista y las colisiones fallan en vez de reutilizar o eliminar.

## Organización Domain-Driven Design

El monorepo usa una arquitectura DDD ligera y explícita:

```text
packages/
  core/
    src/
      domain/
        worker/              # lenguaje ubicuo y estado del agregado Worker
      application/
        worker-manager.ts    # casos de uso: spawn, steer, cancel, respond, reconcile
      infrastructure/
        acp/                 # adapter ACP + proceso agy + simulador de protocolo
        persistence/         # WorkerStore, JSONL journal y snapshots
        workspace/           # adapter git-worktree
        langfuse/            # exporter OTLP: cola acotada, backoff, checkpoints, redacción
      shared/                # shared kernel pequeño: ids, tiempo, errores, JSON seguro
  pi-extension/
    src/index.ts             # interfaz supervisora: tools Pi, comandos y notificaciones
    src/ui/                  # roster widget/overlay, visor de worker, content builder
  capability-probe/
    src/                     # interfaz de validación de capacidades reales/mocks
python/                      # utilidades independientes de validación de journal
tests/fixtures/              # fixtures de protocolo/journal
```

### Bounded contexts

| Contexto                                                       | Responsabilidad                                                       | No hace                                                                   |
| -------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Worker Orchestration (`core/domain` + `core/application`)      | identidad, lifecycle, decisiones de control y coordinación de workers | hablar JSON-RPC directamente fuera del adapter ni renderizar UI           |
| ACP Infrastructure (`core/infrastructure/acp`)                 | transporte/process ownership y traducción protocolar                  | decidir política de workers                                               |
| Persistence Infrastructure (`core/infrastructure/persistence`) | journal, replay, snapshots, ordering                                  | interpretar semántica de negocio más allá del estado persistido           |
| Workspace Infrastructure (`core/infrastructure/workspace`)     | asignación git-worktree                                               | limpiar/reutilizar worktrees automáticamente                              |
| Supervisor Interface (`pi-extension`)                          | exponer casos de uso a Pi y notificar concisamente                    | ejecutar tools del worker ni retransmitir transcript completo por defecto |
| Capability Validation (`capability-probe`)                     | medir capacidades reales/mocks y producir evidencia                   | alterar control operativo de workers                                      |
| Journal Utilities (`python`)                                   | validación externa simple del formato JSONL                           | ser la fuente de verdad en runtime                                        |

Detalles en [`docs/domain-driven-design.md`](docs/domain-driven-design.md) y [`docs/architecture.md`](docs/architecture.md).

## Requisitos

- Node.js `>=22.19.0` (validado con 22.23.5)
- pnpm 10.x
- uv/Python para utilidades opcionales
- Pi 1.7.x
- Antigravity CLI `agy` 1.5.x
- git para worktrees

Verifica:

```bash
node --version
pnpm --version
pi --version
agy --version
```

## Instalación y validación

```bash
pnpm install
pnpm ready
```

`pnpm ready` ejecuta:

1. `vp check` — formato, lint y typecheck;
2. tests de todos los paquetes;
3. builds de todos los paquetes.

Comandos individuales:

```bash
pnpm check
pnpm test
pnpm build
pnpm probe:mock
uv run python/journal_verify.py tests/fixtures/events.jsonl
```

## Cargar la extensión en Pi

Desde la raíz del repo, después de `pnpm build`:

```bash
pi install ./packages/pi-extension -l    # project-local (este repo, requiere aprobar confianza)
pi install ./packages/pi-extension       # global (todos los proyectos)
```

Notas operativas:

- El `package.json` de la extensión declara `"pi": { "extensions": ["./src/index.ts"] }`; sin ese campo pi ignora el paquete silenciosamente.
- `.pi/settings.json` del repo ya viene cableado — al abrir pi dentro del repo y aprobar la confianza, la extensión carga sola.
- `/reload` recarga la extensión tras editar código.
- Verificación rápida dentro de pi: `> qué tools worker_* tienes disponibles?` debería listar nueve.

Pi necesita su propio provider configurado para el supervisor (independiente de la auth de los workers). Para usar CLIProxyAPI como provider del supervisor — protocolo Anthropic directo en `:8317`, sin daemon intermedio — ver [`docs/configuration.md`](docs/configuration.md).

## Uso básico del supervisor

Herramientas expuestas al modelo de Pi:

| Tool                     | Propósito                                                  |
| ------------------------ | ---------------------------------------------------------- |
| `worker_spawn`           | crear/encolar worker y devolver `workerId` rápidamente     |
| `worker_list`            | roster compacto sin transcripts                            |
| `worker_status`          | estado, capabilities y requests abiertos                   |
| `worker_result`          | resultado final o estado si sigue activo                   |
| `worker_activity`        | eventos locales acotados; entra explícitamente al contexto |
| `worker_steer`           | enviar instrucción adicional a la sesión ACP               |
| `worker_cancel`          | cancelar turno actual                                      |
| `worker_respond`         | responder permission/elicitation abierto                   |
| `worker_trace`           | resumen acotado del trace Langfuse del worker (API v2)     |
| `langfuse_export_status` | salud del exporter: cola, drops, fallos, checkpoints       |

Ejemplo de llamada conceptual a `worker_spawn`:

```json
{
  "prompt": "Implementa la función pedida y ejecuta los tests relevantes.",
  "title": "implementar parser",
  "repoRoot": ".",
  "workspacePolicy": "git-worktree",
  "settings": {
    "modelProvider": "gemini"
  },
  "upstreamProvider": "openrouter",
  "upstreamModel": "x-ai/grok-4.7"
}
```

`upstreamProvider` y `upstreamModel` son metadata no secreta para observabilidad/capabilities; no cambian el enrutamiento. El enrutamiento real lo determina el endpoint Gemini-compatible y la configuración externa/proxy.

## UI en vivo dentro de Pi

| Comando                  | Qué hace                                  |
| ------------------------ | ----------------------------------------- |
| `/agy-workers`           | overlay interactivo con el roster en vivo |
| `/agy-worker <workerId>` | abre el visor de actividad de un worker   |

Widget persistente bajo el editor con el resumen del roster. En el visor: composer de steering (`s`), cancelación (`x`), acciones de permiso/pregunta (`p`, `Enter` aprueba, `d` rechaza), scroll con freeze (`j`/`k`, `g`/`G`). Guía completa de teclas y flujo en [`docs/how-to-use-agy-workers.md`](docs/how-to-use-agy-workers.md).

## Autenticación y endpoints

La arquitectura no inventa un modo especial para proxies. Usa el comportamiento oficial de `agy`:

- Google/Gemini Enterprise login;
- Gemini API key;
- endpoint Gemini-compatible mediante `GOOGLE_GEMINI_BASE_URL`;
- Application Default Credentials si el entorno está configurado.

Para CLIProxyAPI/OpenRouter hay dos caminos (el primero no requiere exports en cada shell):

**Env file (recomendado)** — la extensión lee archivos dotenv y los aplica como defaults a todos los workers:

```
# ~/.pi-agy-fusion/env  (chmod 600, nunca commitear)
GEMINI_API_KEY=<access-key-local-de-cliproxy>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

También `<proyecto>/.pi-agy-fusion/env` como override por proyecto. Variables ya exportadas en shell ganan sobre el archivo; los valores nunca se journalizan.

**Exports de shell (alternativo)**:

```bash
export GEMINI_API_KEY="<access-key-local-de-cliproxy>"
export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:8317"
```

No añadas `/v1beta` al base URL.

`GEMINI_API_KEY` solo no basta para `agy acp`: Antigravity también necesita `modelProvider: "gemini"` en settings. En vez de editar `~/.gemini`, pasa `settings` al worker; el manager escribe una copia aislada con permisos `0600` y ejecuta `agy acp --gemini-dir <dir>`.

Detalles en [`docs/configuration.md`](docs/configuration.md) y [`docs/antigravity-acp.md`](docs/antigravity-acp.md).

## Modelos de workers: ids fijos y aliases

`agy acp` acepta únicamente 8 ids fijos vía `session/set_config_option` (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.8/3.7/3.6-flash`, `gemini-3.1-pro`) — están hardcodeados en el binario de Antigravity y no se pueden expandir. Son solo etiquetas: el modelo real que ejecuta cada una lo decide el alias correspondiente en CLIProxyAPI. El supervisor selecciona la etiqueta por worker con el parámetro `model` de `worker_spawn`.

Caveat verificado: en CLIProxyAPI `alias` **reemplaza** el nombre público del entry — un upstream usado tanto por workers (alias) como por clientes directos (nombre real) necesita entries duplicados. Detalles en [`docs/configuration.md`](docs/configuration.md).

## Documentación

| Documento                                                          | Tema                                                       |
| ------------------------------------------------------------------ | ---------------------------------------------------------- |
| [`docs/domain-driven-design.md`](docs/domain-driven-design.md)     | bounded contexts, agregados, capas y lenguaje ubicuo       |
| [`docs/architecture.md`](docs/architecture.md)                     | arquitectura integral y flujo de control/datos             |
| [`docs/antigravity-acp.md`](docs/antigravity-acp.md)               | ACP, lifecycle, auth, modelos y limitaciones               |
| [`docs/worker-lifecycle.md`](docs/worker-lifecycle.md)             | estados, steering, cancelación, permisos y preguntas       |
| [`docs/persistence-recovery.md`](docs/persistence-recovery.md)     | journal JSONL, snapshots, replay y reconciliación          |
| [`docs/pi-extension.md`](docs/pi-extension.md)                     | tools, notificaciones, aislamiento de contexto y uso en Pi |
| [`docs/how-to-use-agy-workers.md`](docs/how-to-use-agy-workers.md) | guía práctica diaria: comandos, teclas, flujo, caveats     |
| [`docs/workspaces.md`](docs/workspaces.md)                         | política de directorios y git worktrees                    |
| [`docs/configuration.md`](docs/configuration.md)                   | configuración soportada y ejemplos CLIProxy/OpenRouter     |
| [`docs/security.md`](docs/security.md)                             | secretos, redacción, permisos, workspaces y riesgos        |
| [`docs/capability-matrix.md`](docs/capability-matrix.md)           | capacidades soportadas/no verificadas con evidencia        |
| [`docs/validation.md`](docs/validation.md)                         | comandos, estrategia de tests y probes                     |
| [`docs/troubleshooting.md`](docs/troubleshooting.md)               | diagnóstico de errores comunes                             |
| [`docs/langfuse-roadmap.md`](docs/langfuse-roadmap.md)             | diseño de la integración Langfuse (implementada vía OTLP)  |

## Limitaciones actuales

Verificado contra harness real (evidencia en [`docs/capability-matrix.md`](docs/capability-matrix.md)):

- permisos y elicitation fluyen end-to-end con modelo real;
- steering se acepta mid-turn pero con **semántica de cola** — no interrumpe la generación en curso;
- concurrencia multiworker same-process y cross-process.

No verificado o con evidencia negativa:

- **continuidad de contexto tras `session/resume` cross-process** — el resume es aceptado pero el worker no recordó el contenido del turno original en probes; trátalo como sesión fresca hasta nueva evidencia;
- tool calling complejo, contextos grandes y diferencias por upstream model — depende del modelo rutado por cada alias;
- la UI overlay compila y tiene tests de contenido, pero conviene ejercitarla en una sesión TUI real antes de depender de ella.

## Estado del repositorio

Langfuse está implementado como telemetría asíncrona (fase 4) y **nunca** participa en el control operativo: el journal local sigue siendo la fuente de verdad. El export es OTLP/HTTP (`/api/public/otel/v1/traces`) porque Langfuse Cloud retiró la API v3 de ingestion el 2026-11-16; validado end-to-end contra cloud real. Deshabilitado por default — activación en [`docs/how-to-use-agy-workers.md`](docs/how-to-use-agy-workers.md#langfuse-opcional).
