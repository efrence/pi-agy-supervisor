# Cómo usar pi-agy-fusion (workers Antigravity)

Guía práctica de uso diario. Para arquitectura y diseño ver [`architecture.md`](architecture.md); para capacidades verificadas ver [`capability-matrix.md`](capability-matrix.md).

## Instalación y carga

La extensión se instala con el installer de pi:

```bash
cd ~/Dev/pi-agy-fusion
pnpm build                                # necesario: core se consume desde dist
pi install ./packages/pi-extension -l     # project-local (solo este repo)
pi install ./packages/pi-extension        # global (todos los proyectos)
```

Requisitos para que cargue:

- El `package.json` de la extensión declara `"pi": { "extensions": ["./src/index.ts"] }` — sin ese campo pi no sabe qué archivo cargar y la extensión se ignora silenciosamente.
- La instalación project-local (`.pi/settings.json`) solo carga **dentro del repo** y requiere aprobar la confianza del proyecto la primera vez.
- `/reload` recarga extensiones en ubicaciones auto-descubiertas tras editar el código.

Verificación rápida de que está cargada — dentro de pi:

```
> qué tools worker_* tienes disponibles?
```

debería listar `worker_spawn`, `worker_list`, `worker_status`, `worker_result`, `worker_activity`, `worker_steer`, `worker_cancel`, `worker_respond`, `worker_trace`.

## Las dos capas de uso

### 1. Lenguaje natural (la forma principal)

El usuario **no** llama las tools directamente: el modelo supervisor las usa cuando se le pide trabajo delegable:

```
> implementa la migración de la tabla users en un worker mientras yo reviso el PR
> cómo va el worker?
> dale steer: usa transacciones en vez de queries sueltas
> cancela el worker de la migración
```

El supervisor decide cuándo usar `worker_spawn`, `worker_status`, `worker_steer`, `worker_cancel`, `worker_result`. Los workers corren en procesos `agy acp` **independientes** — no bloquean la conversación con pi y sobreviven (vía journal) a reinicios del supervisor.

### 2. Comandos slash (inspección y control visual directo)

| Comando                  | Qué hace                                                       |
| ------------------------ | -------------------------------------------------------------- |
| `/agy-workers`           | Overlay interactivo con el roster en vivo de todos los workers |
| `/agy-worker <workerId>` | Abre el visor de actividad directamente para un worker         |

Además hay un **widget persistente bajo el editor** con el resumen compacto del roster (estado, actividad reciente, elapsed) — visible sin abrir nada.

## Teclas del roster (`/agy-workers`)

| Tecla                  | Acción                                 |
| ---------------------- | -------------------------------------- |
| `↑`/`↓` o `k`/`j`      | Moverse entre workers                  |
| `Enter`                | Abrir el visor del worker seleccionado |
| `q` / `Esc` / `Ctrl+C` | Cerrar                                 |

Al cerrar el visor se vuelve al roster; al cerrar el roster se sale del todo.

## Teclas del visor de worker

| Tecla                                 | Acción                                                            |
| ------------------------------------- | ----------------------------------------------------------------- |
| `Enter` o `s`                         | Abrir el composer de steering; `Enter` envía la guía              |
| `x`                                   | Cancelar el worker                                                |
| `p`                                   | Responder/abrir el request pendiente (permiso o pregunta)         |
| `j`/`k`, flechas, `PageUp`/`PageDown` | Scroll (subir congela el auto-follow; volver al fondo lo reanuda) |
| `g` / `G` (o `Home`/`End`)            | Ir al inicio / al final                                           |
| `Enter` sobre opción de request       | Aprobar/elegir esa opción                                         |
| `d` sobre request                     | Rechazar/cancelar el request                                      |
| `q` / `Esc`                           | Cerrar el visor                                                   |

## Flujo típico completo

1. Abrir `pi` dentro del proyecto de trabajo.
2. Pedir en lenguaje natural: `> spawnea un worker que escriba tests para src/foo.ts`.
3. El widget bajo el editor empieza a actualizarse: estado `running`, última actividad.
4. Si el worker pide permiso (ej. escribir un archivo) o hace una pregunta, llega una notificación al supervisor y el worker aparece marcado en el roster; con `/agy-workers` → `Enter` → `p` se abre la UI de acciones y se aprueba (`Enter` sobre la opción) o se rechaza (`d`).
5. Para redirigir el trabajo sin esperar al supervisor: composer de steering con `s` en el visor.
6. Al terminar, el supervisor recibe la notificación de completion y usa `worker_result` para integrar el resultado en la conversación.

## Caveats verificados con harness real

- **Steering es cola, no interrupción.** El steer se acepta mid-turn pero se procesa cuando el turno en curso termina; no corta la generación actual (verificado: el worker completó su conteo hasta el final antes de atender el steer).
- **Resume cross-process no restaura contexto confiablemente.** Tras un restart del proceso agy, no asumir que el worker recuerda el turno previo; el journal local de `.pi-agy-fusion/` es la fuente de verdad para reconstruir estado.
- **Permisos y elicitation sí fluyen end-to-end** con modelo real (verificado con upstream gratuito).
- **El modelo del worker** se selecciona entre los 8 ids fijos que acepta `agy acp` (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.x-flash`, `gemini-3.1-pro`). El routing real lo deciden los aliases de CLIProxyAPI — ver [`configuration.md`](configuration.md). Hoy `gemini-4-neon` → `baidu/ernie-5.5-flash-preview:free` (costo $0).

## Skill del supervisor

El paquete incluye el skill `supervising-agy-workers` (`skills/supervising-agy-workers/SKILL.md`) que pi carga automáticamente con la extensión. Le enseña al modelo supervisor el conocimiento operativo que no cabe en descripciones de tools: los 8 ids de modelo válidos (y por qué los nombres upstream no sirven), prompts autocontenidos, disciplina de monitoreo sin polling, semántica de cola del steering, y la obligación de responder permisos pronto. Si el supervisor comete errores de uso (modelos inválidos, settings faltantes), revisa primero que el skill esté cargado.

## Credenciales de workers (env file)

Los procesos `agy` heredan el entorno de pi. Para no tener que exportar `GEMINI_API_KEY` en cada shell, la extensión lee archivos de env estilo dotenv y los aplica como defaults a **todos** los workers:

| Archivo                         | Alcance                               |
| ------------------------------- | ------------------------------------- |
| `~/.pi-agy-fusion/env`          | machine-global, todos los proyectos   |
| `<proyecto>/.pi-agy-fusion/env` | solo ese proyecto (tiene precedencia) |

Formato `KEY=VALUE`, un par por línea, `#` comentarios. Ejemplo típico con CLIProxy:

```
GEMINI_API_KEY=<access-key-de-cliproxy>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

Reglas:

- **chmod 600, nunca commitear** — el proyecto `.pi-agy-fusion/` ya está gitignored.
- Los valores del archivo solo llenan huecos: una variable ya presente en el entorno de pi (exportada en shell) **gana** sobre el archivo.
- Los valores nunca se journalizan — el journal registra únicamente los nombres de las keys.
- Sin estas credenciales el worker falla en spawn con `Authentication required` (verificado).

## Langfuse (opcional)

Export deshabilitado por default. Para activarlo, exportar antes de abrir pi:

```bash
export PI_AGY_LANGFUSE_ENABLED=true
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
export LANGFUSE_BASE_URL=https://cloud.langfuse.com   # opcional si es cloud
export PI_AGY_LANGFUSE_EXPORT_PAYLOADS=true           # opcional: incluir prompts/contenido redactado
```

Con export activo:

- El supervisor puede usar `worker_trace` (resume observaciones del trace del worker vía API v2) y `langfuse_export_status` (salud del exporter: cola, drops, fallos).
- El transporte es OTLP/HTTP (`/api/public/otel/v1/traces`); la API v3 de ingestion fue retirada de Langfuse Cloud el 2026-11-16 — ver [`langfuse-roadmap.md`](langfuse-roadmap.md).
- El export nunca bloquea ni interfiere con los workers: cola acotada con drop-oldest, backoff exponencial y checkpoints en `.pi-agy-fusion/langfuse-checkpoints.json`.

## Troubleshooting rápido

| Síntoma                                   | Causa probable                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/agy-workers` no aparece en autocomplete | La extensión no está instalada para este directorio (project-local vs global), o falta el campo `pi` en package.json, o el proyecto no está aprobado como confiado |
| Tools worker_* ausentes                   | Igual que arriba; verificar con `> qué tools worker_* tienes?`                                                                                                     |
| Worker no arranca / error de modelo       | El id de modelo no es uno de los 8 fijos de agy, o el alias no rutea en CLIProxy — ver [`troubleshooting.md`](troubleshooting.md)                                  |
| `worker_trace` dice "export disabled"     | Falta `PI_AGY_LANGFUSE_ENABLED=true` o las keys en el entorno de pi                                                                                                |
