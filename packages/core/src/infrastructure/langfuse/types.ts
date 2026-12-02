/** Configuration for the Langfuse exporter. Export is disabled by default and
 * never participates in worker control flow.
 *
 * Transport: OTLP/HTTP JSON against POST {host}/api/public/otel/v1/traces.
 * Langfuse Cloud shut down the classic v3 ingestion API on 2026-11-16; the
 * OpenTelemetry endpoint is the only supported trace ingestion path. */
export interface LangfuseExporterConfig {
  enabled: boolean;
  /** Langfuse base URL, e.g. https://cloud.langfuse.com */
  host: string;
  publicKey: string;
  secretKey: string;
  /** When false, message/tool payloads are replaced with metadata only. */
  exportPayloads: boolean;
  /** Hard cap applied to any single exported string field. */
  maxPayloadChars: number;
  flushIntervalMs: number;
  maxBatchSize: number;
  /** Bounded in-memory queue; oldest items are dropped beyond this size. */
  maxQueueSize: number;
  requestTimeoutMs: number;
}

export const defaultLangfuseExporterConfig: LangfuseExporterConfig = {
  enabled: false,
  host: "https://cloud.langfuse.com",
  publicKey: "",
  secretKey: "",
  exportPayloads: false,
  maxPayloadChars: 2000,
  flushIntervalMs: 2000,
  maxBatchSize: 50,
  maxQueueSize: 2000,
  requestTimeoutMs: 10000,
};

export interface LangfuseExporterStats {
  enabled: boolean;
  queued: number;
  sent: number;
  dropped: number;
  failed: number;
  retries: number;
  lastError?: string;
  lastSuccessAt?: string;
  checkpoints: Record<string, number>;
}

/** OTLP/JSON attribute value shapes. */
export type OtelValue =
  | { stringValue: string }
  | { intValue: number }
  | { boolValue: boolean }
  | { doubleValue: number };

export interface OtelAttribute {
  key: string;
  value: OtelValue;
}

export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano?: string;
  attributes: OtelAttribute[];
  status?: { code: number; message?: string };
}

/** A finished span ready for export, with the journal position that produced
 * it — the checkpoint advances to that sequence once the batch is acked. */
export interface PendingSpan {
  span: OtelSpan;
  workerId: string;
  sequence: number;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;
