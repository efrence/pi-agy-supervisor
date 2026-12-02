# Validación y pruebas

## Estrategia

Hay tres niveles de evidencia:

1. **tests deterministas**: verifican decisiones del worker manager con un simulador ACP en proceso;
2. **tests de infraestructura local**: verifican journal y git worktrees;
3. **probes reales**: verifican qué soporta el `agy acp` instalado y el endpoint configurado.

No tratamos el simulador como prueba de comportamiento del harness real. Sirve para probar nuestro control ante eventos ACP.

## Comandos principales

```bash
pnpm install
pnpm check
pnpm test
pnpm build
pnpm ready
```

Desglose:

| Comando                                                       | Qué valida                        |
| ------------------------------------------------------------- | --------------------------------- |
| `pnpm check`                                                  | formato, lint y typecheck Vite+   |
| `pnpm test`                                                   | Vitest de todos los paquetes      |
| `pnpm build`                                                  | builds de core, extensión y probe |
| `pnpm ready`                                                  | check + test + build              |
| `pnpm probe:mock`                                             | capability probe contra simulador |
| `uv run python/journal_verify.py tests/fixtures/events.jsonl` | integridad del journal fixture    |

## Cobertura determinista actual

### Worker manager

Cubre:

- spawn → initialize → session/new → prompt → completion;
- resultado textual;
- permission request abierta y resolución;
- elicitation/question routing;
- cancelación mediante `session/cancel`;
- steering como prompt adicional;
- reconciliación después de restart;
- invalidación de stale requests;
- aplicación de modelo vía `session/set_config_option`;
- concurrencia/cola con dos workers independientes;
- settings aisladas por worker;
- `--gemini-dir` explícito y rechazo de settings secret-looking;
- git worktree como workspace default;
- cierre limpio sin writes tardíos.

### Worker store

Cubre:

- append/replay;
- snapshot;
- ordering monótono;
- líneas inválidas;
- forward compatibility de eventos desconocidos;
- invalidación de requests.

### Git worktree

Cubre:

- creación de worktree;
- branch/path derivados;
- rechazo de colisión sin borrar ni reutilizar.

## Capability probe

Mock:

```bash
pnpm probe:mock
```

Real conceptual:

```bash
GEMINI_API_KEY=<key> \
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317 \
pnpm --filter @pi-agy-fusion/capability-probe exec tsx src/cli.ts probe \
  --mode real \
  --gemini-dir /absolute/path/to/isolated-gemini-dir
```

No escribas claves reales en comandos documentados, scripts commiteados ni fixtures. Exporta variables en tu shell o usa un mecanismo local seguro.

## Interpretación de resultados

Una capacidad debe marcarse:

- `supported` solo si hay evidencia directa;
- `unsupported` si el servidor/modelo la rechaza de forma reproducible;
- `unverified` si no se ha ejercitado;
- `manager-covered` o equivalente si el simulador valida nuestro comportamiento pero falta harness real.

No convertir tests de manager en claims sobre Antigravity.

## Checks de formato/Markdown

`vp check` también procesa Markdown. Si falla por formato, ejecuta:

```bash
pnpm exec vp check --fix
```

y revisa el diff antes de aceptar cambios masivos.

## Flakiness conocida y prevención

Hubo una carrera de cleanup causada por workers todavía arrancando mientras el test terminaba. Se resolvió esperando workers en arranque durante `shutdown()` antes de cerrar store/listeners.

Si aparece `ENOTEMPTY` en temp dirs:

1. no aumentar timeouts a ciegas;
2. buscar writes tardíos;
3. asegurar que `shutdown` espera arranques y cierra journal antes de cleanup.

## Validación manual mínima antes de commit

```bash
pnpm ready
uv run python/journal_verify.py tests/fixtures/events.jsonl
pnpm probe:mock
```

Si cambió integración real, añade probe real contra la versión instalada y actualiza [`capability-matrix.md`](capability-matrix.md).

## Qué falta automatizar

- probe real multiworker;
- permisos reales con tool controlada;
- elicitation real;
- steering real de turno largo;
- resume/load después de cerrar proceso;
- comparación por upstream model;
- exportador Langfuse cuando exista.
