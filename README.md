# pi-agy-fusion

Supervisor en [Pi](https://github.com/earendil-works/pi) que delega trabajo de implementación a workers independientes ejecutados por el harness oficial de Antigravity mediante `agy acp` y el Agent Client Protocol (ACP).

El objetivo de las fases 0–2 es establecer una base operativa correcta: identidad estable de workers, control de sesiones ACP, journal local recuperable, permisos/preguntas accionables, steering, cancelación, aislamiento de workspaces y una matriz de capacidades verificada. Langfuse queda fuera de este corte; la integración asíncrona es fase posterior.

> Estado: prototipo funcional validado localmente. No todos los comportamientos dependientes de modelo/harness están verificados todavía; ver [`docs/capability-matrix.md`](docs/capability-matrix.md).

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
      shared/                # shared kernel pequeño: ids, tiempo, errores, JSON seguro
  pi-extension/
    src/index.ts             # interfaz supervisora: tools Pi, comandos y notificaciones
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
pi -e ./packages/pi-extension/src/index.ts
```

También puede instalarse como fuente de extensión si prefieres la gestión de Pi:

```bash
pi install ./packages/pi-extension -l
```

Pi necesita su propio provider configurado para el supervisor. Esa configuración es independiente de la autenticación/modelo de los workers Antigravity.

## Uso básico del supervisor

Herramientas expuestas al modelo de Pi:

| Tool              | Propósito                                                  |
| ----------------- | ---------------------------------------------------------- |
| `worker_spawn`    | crear/encolar worker y devolver `workerId` rápidamente     |
| `worker_list`     | roster compacto sin transcripts                            |
| `worker_status`   | estado, capabilities y requests abiertos                   |
| `worker_result`   | resultado final o estado si sigue activo                   |
| `worker_activity` | eventos locales acotados; entra explícitamente al contexto |
| `worker_steer`    | enviar instrucción adicional a la sesión ACP               |
| `worker_cancel`   | cancelar turno actual                                      |
| `worker_respond`  | responder permission/elicitation abierto                   |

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

## Autenticación y endpoints

La arquitectura no inventa un modo especial para proxies. Usa el comportamiento oficial de `agy`:

- Google/Gemini Enterprise login;
- Gemini API key;
- endpoint Gemini-compatible mediante `GOOGLE_GEMINI_BASE_URL`;
- Application Default Credentials si el entorno está configurado.

Para CLIProxyAPI/OpenRouter:

```bash
export GEMINI_API_KEY="<access-key-local-de-cliproxy>"
export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:8317"
```

No añadas `/v1beta` al base URL.

`GEMINI_API_KEY` solo no basta para `agy acp`: Antigravity también necesita `modelProvider: "gemini"` en settings. En vez de editar `~/.gemini`, pasa `settings` al worker; el manager escribe una copia aislada con permisos `0600` y ejecuta `agy acp --gemini-dir <dir>`.

Detalles en [`docs/configuration.md`](docs/configuration.md) y [`docs/antigravity-acp.md`](docs/antigravity-acp.md).

## Documentación

| Documento                                                      | Tema                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------- |
| [`docs/domain-driven-design.md`](docs/domain-driven-design.md) | bounded contexts, agregados, capas y lenguaje ubicuo       |
| [`docs/architecture.md`](docs/architecture.md)                 | arquitectura integral y flujo de control/datos             |
| [`docs/antigravity-acp.md`](docs/antigravity-acp.md)           | ACP, lifecycle, auth, modelos y limitaciones               |
| [`docs/worker-lifecycle.md`](docs/worker-lifecycle.md)         | estados, steering, cancelación, permisos y preguntas       |
| [`docs/persistence-recovery.md`](docs/persistence-recovery.md) | journal JSONL, snapshots, replay y reconciliación          |
| [`docs/pi-extension.md`](docs/pi-extension.md)                 | tools, notificaciones, aislamiento de contexto y uso en Pi |
| [`docs/workspaces.md`](docs/workspaces.md)                     | política de directorios y git worktrees                    |
| [`docs/configuration.md`](docs/configuration.md)               | configuración soportada y ejemplos CLIProxy/OpenRouter     |
| [`docs/security.md`](docs/security.md)                         | secretos, redacción, permisos, workspaces y riesgos        |
| [`docs/capability-matrix.md`](docs/capability-matrix.md)       | capacidades soportadas/no verificadas con evidencia        |
| [`docs/validation.md`](docs/validation.md)                     | comandos, estrategia de tests y probes                     |
| [`docs/troubleshooting.md`](docs/troubleshooting.md)           | diagnóstico de errores comunes                             |
| [`docs/langfuse-roadmap.md`](docs/langfuse-roadmap.md)         | diseño pendiente de exportación histórica asíncrona        |

## Limitaciones actuales

No exponemos como confiables capacidades que aún no se han verificado contra el harness real:

- `session/resume` / `session/load` y continuación después de cerrar proceso;
- steering real en turnos largos;
- preguntas/elicitation reales;
- permisos reales en todos los modos;
- concurrencia real multiworker;
- tool calling complejo, contextos grandes y diferencias por upstream model.

El simulador valida el comportamiento de nuestro manager ante esos eventos; eso no equivale a probar que Antigravity o el modelo upstream siempre los emite.

## Estado del repositorio

Este proyecto aún no depende de Langfuse para control operativo. La exportación histórica se añadirá después siguiendo [`docs/langfuse-roadmap.md`](docs/langfuse-roadmap.md).
