export function jsonClone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function errorInfo(error: unknown): {
  message: string;
  code?: string | number;
  details?: unknown;
} {
  if (error instanceof Error) {
    const coded = error as Error & { code?: string | number };
    return { message: error.message, code: coded.code };
  }
  if (typeof error === "object" && error !== null) {
    const obj = error as { message?: unknown; code?: unknown };
    return {
      message: typeof obj.message === "string" ? obj.message : JSON.stringify(error),
      code: typeof obj.code === "string" || typeof obj.code === "number" ? obj.code : undefined,
      details: error,
    };
  }
  return { message: String(error) };
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

export function safeUrlHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).host;
  } catch {
    return undefined;
  }
}
