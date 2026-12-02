# Troubleshooting

## `Authentication required` en `session/new`

Síntoma:

```text
ACP error -32000: Authentication required
```

Causas frecuentes:

1. no hay login OAuth válido;
2. `GEMINI_API_KEY` está ausente o no es visible para el proceso;
3. `modelProvider: "gemini"` falta en settings.

Acciones:

- verifica que la variable existe en el shell que arranca Pi;
- pasa `settings: { "modelProvider": "gemini" }` a `worker_spawn`;
- no asumas que la key de OpenRouter es una Gemini API key; para CLIProxy debe ser la access key local del proxy;
- confirma que `GOOGLE_GEMINI_BASE_URL` apunta al root del endpoint.

## Endpoint `/v1beta` incorrecto

Incorrecto:

```bash
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317/v1beta
```

Correcto:

```bash
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

`agy` añade internamente la parte de path.

## `agy` no encontrado

Verifica:

```bash
agy --version
which agy
```

Si Pi corre desde un entorno GUI/IDE con PATH distinto, arráncalo desde el shell donde `agy` sí existe o pasa `command` absoluto en spawn/configuración cuando esté expuesto.

## Modelo rechazado

Si `model` falla:

- consulta `worker_status` o journal para ver config options;
- usa exactamente un value anunciado por `session/new`;
- no uses `customModelsConfig` como si fuera selector ACP;
- para CLIProxy, configura alias del upstream al nombre visible.

## Worker queda `queued`

Causas:

- `PI_AGY_MAX_CONCURRENT_WORKERS` agotado;
- workers anteriores no terminaron;
- manager aún no procesó cola.

Acciones:

- `worker_list`;
- cancela workers innecesarios;
- revisa procesos `agy` huérfanos;
- aumenta concurrencia solo si la supervisión/upstream lo permite.

## Worker queda `running` sin texto

No lo marques automáticamente como fallido. Puede estar ejecutando una tool silenciosa. Usa:

1. `worker_status`;
2. `worker_activity` con `limit` pequeño;
3. inactivity notifications;
4. procesos locales (`ps`) si sospechas runtime muerto.

## Request no puede responderse

Errores esperados:

- ya cerrada;
- runtime stale;
- worker disconnected;
- option inválida.

Después de restart/disconnect no se permite responder requests antiguos. Esto es deliberado: responder podría aplicarse a una ejecución desconocida.

## Worktree collision

Si spawn/start falla porque path/branch existe:

- inspecciona el worktree existente;
- decide si es de otra tarea;
- no lo borres automáticamente;
- crea un worker nuevo o limpia manualmente después de confirmar.

## Journal corrupto

Síntomas: líneas inválidas contadas al cargar.

Acciones:

```bash
uv run python/journal_verify.py .pi-agy-fusion/events.jsonl
```

El sistema puede omitir líneas corruptas, pero una corrupción repetida indica writes concurrentes, crash durante append o edición manual. Conserva copia antes de intentar reparar.

## `ENOENT`/`ENOTEMPTY` en tests

Si es intermitente durante cleanup de temp dirs:

- revisar writes tardíos al journal;
- verificar `shutdown()`;
- no ocultarlo solo con retries;
- repetir el test varias veces para confirmar.

## Extension no ve cambios de core

`pi-extension` consume `@pi-agy-fusion/core` desde `dist`. Después de editar core:

```bash
pnpm build
```

y reinicia/recarga Pi.

## Problemas de formato Markdown

`vp check` procesa Markdown. Si falla:

```bash
pnpm exec vp check --fix
```

Luego revisa el diff para asegurar que solo cambió formato.

## Datos sensibles en terminal/transcript

Si una clave apareció en output o conversación:

1. no la copies nuevamente;
2. rota la clave si el transcript puede salir de tu máquina;
3. revisa shell history/config/journal;
4. actualiza cualquier archivo accidental antes de commit.

## Cuándo pedir evidencia adicional

Antes de cambiar arquitectura por un fallo, captura:

- versión `agy`;
- auth methods anunciados;
- config options de `session/new`;
- stop reason/error ACP exacto;
- journal relevante redacted;
- endpoint base URL sin secretos;
- upstream metadata esperada.
