# Seguridad

## Superficie de riesgo

Un worker Antigravity puede ejecutar tools dentro de su workspace. Por tanto, el sistema debe tratarse como ejecución semiautónoma de código/instrucciones, no como simple generación de texto.

Riesgos principales:

- modificación de archivos fuera del workspace si el cwd/permiso es incorrecto;
- ejecución de comandos peligrosos por shell tools;
- prompts maliciosos o poisoned repositories;
- secretos copiados a prompts, tool outputs o journal;
- respuestas automáticas a permission requests sin revisión;
- confusión entre supervisor Pi y worker Antigravity.

## Secretos

### No persistir secretos

No escribas valores de estos tipos en prompts, settings, journal, tests, fixtures ni docs:

- `GEMINI_API_KEY` real o CLIProxy access key;
- OpenRouter API keys;
- OAuth tokens;
- Application Default Credentials;
- cookies o tokens de sesión.

El código registra únicamente metadata no secreta como `hasGeminiApiKey` y `envKeys`.

### Rotación

Si una clave aparece en transcript, terminal compartido, issue o commit, rota la clave. La redacción posterior no elimina copias ya distribuidas.

## Settings aisladas

El archivo de settings por worker usa permisos `0600`. Aun así, no debe contener secretos si puede evitarse. Credenciales deberían residir en el entorno o en el sistema oficial de auth.

## Workspace isolation

Usa `git-worktree` por defecto. No garantiza sandbox de seguridad fuerte, pero reduce colisiones y cambios accidentales en tu checkout principal.

Limitaciones:

- shell tools pueden salir del cwd si el comando lo hace;
- git worktree comparte object database del repo;
- no es container/chroot/seccomp;
- permisos del harness son parte del control, no una barrera absoluta.

## Permission requests

`worker_respond` es una acción de alto impacto. Antes de aprobar:

1. lee `worker_status` para ver el summary/options;
2. usa `worker_activity` con límite pequeño si necesitas contexto;
3. aprueba la opción menos privilegiada disponible;
4. evita `always` salvo confianza explícita.

No implementes auto-approval global hasta que exista una policy engine auditada.

## Prompt injection

Los workers pueden leer archivos del repo que contengan instrucciones maliciosas. El supervisor debe:

- enmarcar tareas con objetivos concretos;
- restringir paths/operaciones esperadas;
- revisar diffs antes de merge;
- no copiar secretos en prompts;
- no asumir que output de worker es factual o seguro.

## Journal

`events.jsonl` es local y no se commitea, pero puede contener:

- prompts;
- paths;
- summaries de tools;
- salidas parciales;
- datos sensibles introducidos por usuarios o repo.

No compartas el journal crudo sin revisión/redacción.

## Redaction en probes

Los probes están diseñados para redactar valores sensibles. Aun así, no envíes salida completa de probes/tests a servicios externos sin revisarla.

## Procesos

Cada worker arranca un proceso `agy acp` separado. La muerte del supervisor invalida requests y marca workers desconectados, pero no promete matar procesos que ya escaparon del ownership del cliente.

Shutdown llama `close()` sobre clientes conocidos. No asumas que esto equivale a enforcement de recursos o kill de forks externos.

## Integración futura Langfuse

Cuando se añada exportación:

- nunca enviar secretos;
- redactar prompts/tool outputs según política;
- muestrear/truncar payloads;
- enviar async;
- failure de telemetría no debe alterar workers;
- documentar retención y residencia de datos.

## Recomendaciones prácticas

- Ejecuta Pi desde el repo correcto, no desde `$HOME`.
- Usa worktrees para cualquier worker que modifique código.
- No pongas `/` ni `$HOME` como `cwd` de un worker.
- Revisa permisos antes de aprobar.
- Rota claves expuestas.
- Mantén `.pi-agy-fusion/` fuera de git.
