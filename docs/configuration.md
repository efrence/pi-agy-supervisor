# Configuración

## Niveles separados

### 1. Supervisor Pi

Pi usa su propia configuración de provider/modelo. Configurarlo es un requisito separado de los workers.

### 2. Runtime Antigravity

`agy acp` usa el sistema oficial de auth/settings de Antigravity. El supervisor no implementa ni reemplaza esa autenticación.

### 3. Metadata upstream opcional

`upstreamProvider` y `upstreamModel` documentan qué backend podría estar detrás del endpoint. No cambian ejecución.

## Configuración de `WorkerManager`

Defaults actuales:

```json
{
  "command": "agy",
  "model": null,
  "maxConcurrentWorkers": 4,
  "workspacePolicy": "git-worktree"
}
```

`model: null` significa que no se fuerza un selector: `agy` usa su propio default/configuración. Si pasas `model`, debe coincidir con un value anunciado por `session/new`.

La extensión permite overrides por worker para `command`, `model`, `geminiDir`, `geminiBaseUrl`, `settings` y workspace. La concurrencia de la extensión se configura antes de arrancar Pi:

```bash
PI_AGY_MAX_CONCURRENT_WORKERS=2 pi -e ./packages/pi-extension/src/index.ts
```

Si la variable no existe o no es un entero positivo, se usa el default de `WorkerManager` (4).

## Endpoint Gemini-compatible

Variables relevantes:

```bash
GEMINI_API_KEY=<key>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

Reglas verificadas:

- no añadir `/v1beta`;
- la key local puede ser una access key de CLIProxy;
- `GEMINI_API_KEY` requiere además `modelProvider: "gemini"` en settings;
- no escribas la key en `settings`, journal, prompts ni repo.

## Settings por worker

Ejemplo:

```json
{
  "settings": {
    "modelProvider": "gemini"
  }
}
```

El manager las escribe en:

```text
.pi-agy-fusion/gemini/<workerId>/antigravity-cli/settings.json
```

y ejecuta:

```text
agy acp --gemini-dir .pi-agy-fusion/gemini/<workerId>
```

El archivo se crea con modo `0600`. El manager rechaza claves que parezcan secretas en cualquier nivel del objeto (`apiKey`, `token`, `password`, `credential`, etc.).

Si ya tienes un directorio validado:

```json
{
  "geminiDir": "/absolute/path/to/gemini-dir"
}
```

## CLIProxy/OpenRouter recomendado

CLIProxy debe exponer upstream models en su superficie Gemini-compatible. Cuando necesites controlar el upstream exacto, crea aliases desde nombres que Antigravity sí selecciona hacia el modelo upstream.

Ejemplo conceptual, redacted:

```yaml
openai-compatibility:
  - name: openrouter
    base-url: https://openrouter.ai/api/v1
    keys:
      - api-key: <openrouter-key>
    models:
      - name: x-ai/grok-4.7
        alias: gemini-3.1-pro
```

Ajusta los nombres visibles según los values exactos que anuncie tu versión de `agy acp`.

Luego:

```bash
export GEMINI_API_KEY=<cliproxy-access-key>
export GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

También puedes pasar `geminiBaseUrl` por worker si no quieres depender del entorno heredado. En `worker_spawn`:

```json
{
  "settings": {
    "modelProvider": "gemini"
  },
  "model": "gemini-3.1-pro",
  "geminiBaseUrl": "http://127.0.0.1:8317",
  "upstreamProvider": "openrouter",
  "upstreamModel": "x-ai/grok-4.7"
}
```

## Variables reenviadas al proceso

El proceso hereda el entorno de Pi, pero el launch metadata solo registra nombres/hechos no secretos. No serializa valores.

Relevantes:

- `GEMINI_API_KEY`;
- `GOOGLE_GEMINI_BASE_URL`;
- `PI_AGY_MAX_CONCURRENT_WORKERS` (lo lee la extensión Pi, no `agy`);
- variables estándar del sistema/proxy;
- credenciales ADC si el entorno las expone.

## Concurrencia

`maxConcurrentWorkers` controla runtimes iniciados. En Pi se configura con `PI_AGY_MAX_CONCURRENT_WORKERS`; programáticamente es opción del constructor de `WorkerManager`. Ajusta según:

- límites upstream;
- CPU/memoria;
- repos grandes;
- fiabilidad de cancelación/steering;
- número de permission prompts pendientes de atención humana.

Un valor alto puede degradar supervisión humana incluso si técnicamente arranca.

## Config options dinámicas

No mantenemos una lista hardcoded como verdad. El harness anuncia config options en `session/new`; el manager usa esa respuesta. Esto evita inconsistencias cuando cambie `agy`.

### Caveat verificado: `alias` reemplaza, no agrega

En CLIProxyAPI, un entry con `alias` deja de responder por su `name` real: el alias **reemplaza** el nombre público en el catálogo y en el routing. Si el mismo upstream lo usan tanto workers agy (por el alias) como pi/otros clientes (por el nombre real), hay que **duplicar el entry**:

```yaml
        - name: "particle-ai/particle-1"
          alias: "gemini-4-neon"      # lo ven los workers agy
        - name: "particle-ai/particle-1"   # lo ven pi y demás clientes
```

Además: el hot-reload no se dispara editando el archivo real si el proceso se inició con el symlink de homebrew (`/opt/homebrew/etc/cliproxyapi.conf`); aplicar cambios puede requerir `brew services restart cliproxyapi` (verificado 2026-12-02).
