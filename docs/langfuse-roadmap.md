# Langfuse integration roadmap

> **Actualización 2026-12-02 (implementado en fase 4):** Langfuse Cloud **eliminó la API v3 de ingestion el 2026-11-16** — el endpoint clásico `POST /api/public/ingestion` responde 410 para todo excepto scores. El exporter implementado usa **OTLP/HTTP JSON** contra `POST {host}/api/public/otel/v1/traces`, validado end-to-end contra Langfuse Cloud v4.92.0 (spans de worker, tools y events visibles en el proyecto real). Las queries usan `GET /api/public/v2/observations?traceId=<hex>` (los endpoints v3 de traces también están retirados). Las secciones de abajo describen el diseño original; donde difieren, manda esta nota y el código en `packages/core/src/infrastructure/langfuse/`.
>
> Decisiones de diseño OTel que reemplazan supuestos v3:
>
> - **Los spans OTel no admiten upsert.** Se emiten una sola vez al terminar: tool calls exportan al completar/fallar, el root span del worker exporta al llegar a estado terminal. Operaciones cortas siguen exportando incrementalmente; no dependemos de un span largo para actividad en vivo.
> - **IDs deterministas en hex:** `traceId = sha256("worker:<workerId>")[0:32]`, spans derivados igual. Replay tras restart reproduce ids idénticos; checkpoints en `langfuse-checkpoints.json` suprimen re-emisión de spans ya confirmados. Duplicados residuales solo si el proceso muere entre el POST exitoso y la escritura del checkpoint (at-least-once documentado).
> - **El traceId ya no es el workerId literal** — es el hex derivado. El tool `worker_trace` hace la conversión internamente.
> - El mapping `langfuse.observation.type=event` funciona: los steer/requests aparecen como EVENTs en la vista de Langfuse (verificado en cloud).


## Estado actual

Langfuse no forma parte de las fases 0–2 implementadas. Esta omisión es deliberada: el control en vivo debe depender del journal local y del runtime ACP, no de un servicio externo de telemetría.

## Rol correcto de Langfuse

Langfuse debe ser:

- historial consultable;
- observabilidad/costes/trazas;
- análisis posterior;
- correlación por `traceId`/`sessionId`/`workerId`.

No debe ser:

- permission decision store;
- control plane de workers;
- cola de prompts;
- mecanismo de restart recovery;
- fuente de verdad para cancellation/steering.

## Arquitectura objetivo

```mermaid
flowchart LR
    Store["WorkerStore events"] --> Queue["cola local de exportación"]
    Queue --> Exporter["Langfuse exporter adapter"]
    Exporter --> Langfuse["Langfuse"]
    Exporter --> Checkpoint["checkpoint/idempotency local"]
```

Reglas:

- consumo asíncrono;
- retries con backoff;
- checkpoints por evento/worker/sequence;
- redacción/truncation antes de salir;
- fallo de Langfuse no altera estado del worker;
- restart reanuda exportación sin duplicar donde sea posible.

## Mapeo propuesto

| Concepto local         | Concepto Langfuse                    |
| ---------------------- | ------------------------------------ |
| worker                 | trace o span raíz según modelo final |
| prompt inicial         | input trace                          |
| ACP session            | session id/metadata                  |
| `session/update`       | observation/event según semántica    |
| permission/elicitation | evento human-in-the-loop             |
| steering               | input adicional/evento               |
| completion             | output/status final                  |
| error                  | error/status metadata                |
| upstream metadata      | metadata, nunca secreto              |

La propuesta exacta requiere revisar la API/SDK de Langfuse vigente antes de implementar.

## Datos que deben redactarse

- secretos/API keys;
- tokens OAuth;
- cookies;
- paths sensibles si la política lo requiere;
- payloads grandes;
- datos personales no necesarios para depuración;
- contenido de archivos salvo opt-in explícito.

## Configuración futura esperada

Ejemplo conceptual:

```json
{
  "langfuse": {
    "enabled": false,
    "host": "https://cloud.langfuse.com",
    "publicKeyEnv": "LANGFUSE_PUBLIC_KEY",
    "secretKeyEnv": "LANGFUSE_SECRET_KEY",
    "exportEvents": true,
    "exportPayloads": false,
    "maxPayloadChars": 4000
  }
}
```

Los secretos deben venir del entorno o secret manager, nunca del journal/repo.

## Errores que no deben repetirse

- bloquear `worker_spawn` por exportación;
- perder control porque Langfuse está caído;
- reconstruir estado operativo leyendo traces;
- escribir respuestas de permission en telemetría antes de aplicarlas localmente;
- asumir que Langfuse conserva ordering exacto del journal;
- guardar prompts completos sin política de retención.

## Criterios de aceptación futuros

1. exportador deshabilitado por default;
2. tests prueban que fallos de exportación no afectan workers;
3. idempotency/checkpoint documentado;
4. redacción verificada por tests;
5. reintentos acotados;
6. métricas básicas de backlog/failed export;
7. documentación de privacidad/retención;
8. capacidad de reconstruir una vista histórica sin depender de ella para control.
