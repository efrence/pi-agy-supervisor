# Workspaces

## Políticas

`worker_spawn` soporta dos políticas:

| Política       | Uso                                          |
| -------------- | -------------------------------------------- |
| `git-worktree` | default; aislar cambios en un worktree nuevo |
| `existing`     | usar un cwd ya existente y explícito         |

## Git worktree

Para cada worker se crea un path y branch determinista:

```text
~/.pi-agy-fusion/worktrees/<sha256(repoRoot)[:16]>/<workerId>
pi-agy/<workerId>
```

Detalles:

- base ref default `HEAD`;
- `git worktree add -b <branch> <path> <baseRef>`;
- el branch prefix default es `pi-agy`;
- caracteres peligrosos en `workerId` se normalizan para path/branch;
- el root puede cambiarse programáticamente con `GitWorktreeManager({ worktreeRoot })` en tests/integraciones.

## Colisiones

Si el path o branch ya existe, la creación falla. El sistema no:

- borra el worktree;
- reutiliza un workspace de otra tarea;
- hace checkout encima de cambios existentes;
- renombra silenciosamente a algo ambiguo.

La colisión debe resolverla el operador o el supervisor generando otro worker.

## Existing workspace

La política `existing` usa `cwd`; si se omite, es el cwd de Pi. Es útil cuando:

- el repositorio no es git;
- ya existe un sandbox/control externo;
- se quiere probar un fixture;
- el operador acepta el riesgo de modificación directa.

El manager convierte paths a absolutos antes de `session/new`.

## Qué no se limpia automáticamente

Nunca se elimina automáticamente:

- worktree;
- branch;
- archivos de trabajo;
- journal;
- `geminiDir` aislado.

Esto puede acumular artifacts. Es intencional: la limpieza es una operación destructiva y debe requerir confirmación explícita/política separada.

## Relación con cwd ACP

El `cwd` enviado a `session/new` es el workspace del worker. Las tools de Antigravity operan desde ahí. Por tanto, la seguridad práctica depende de:

- usar worktrees para repos reales;
- revisar permission requests;
- no apuntar `cwd` a directorios sensibles;
- no lanzar workers con prompts que les pidan modificar fuera del workspace.

## Settings aisladas

Las settings de Antigravity no pertenecen al workspace de código. Se colocan bajo:

```text
.pi-agy-fusion/gemini/<workerId>/
```

Ese directorio no es el cwd del worker; solo se pasa como `--gemini-dir`.

## Casos límite

| Caso                               | Comportamiento                           |
| ---------------------------------- | ---------------------------------------- |
| repo sin commits/base ref inválido | spawn/start falla antes de crear runtime |
| path ya existe                     | falla sin borrar                         |
| branch ya existe                   | falla sin reutilizar                     |
| cwd relativo                       | se resuelve a absoluto                   |
| worker cancelado antes de arrancar | puede no haber creado worktree           |
| runtime desconectado               | worktree se conserva para inspección     |

## Recomendación operativa

Para tareas reales de implementación, usa `git-worktree`. Después de revisar el resultado, decide manualmente:

- merge/cherry-pick;
- preservar branch;
- eliminar worktree con comandos git explícitos.

La automatización de limpieza puede añadirse luego, pero debe ser una operación separada con políticas de retención y confirmación.
