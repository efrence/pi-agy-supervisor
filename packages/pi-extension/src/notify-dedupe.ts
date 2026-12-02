/**
 * Dedupe keys for supervisor notifications. Keys must distinguish genuinely
 * distinct events while absorbing re-emissions of the same one.
 *
 * For ACP requests the requestId is the only sound discriminator: two
 * permission prompts for the same file can share long identical prefixes, so
 * content-prefix keys silently swallowed later notifications (observed in
 * production with successive edit approvals). For lifecycle events the full
 * serialized data discriminates re-emission (identical bytes) from a distinct
 * occurrence (different error or timestamps).
 */
export function notificationDedupeKey(workerId: string, type: string, data: unknown): string {
  const requestId =
    type === "acp_request_opened" && typeof data === "object" && data !== null && "request" in data
      ? (data as { request?: { requestId?: string } }).request?.requestId
      : undefined;
  return requestId
    ? `${workerId}:${type}:${requestId}`
    : `${workerId}:${type}:${JSON.stringify(data)}`;
}
