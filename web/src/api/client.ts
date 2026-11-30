import type { ApiErrorPayload } from "./types";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  readonly details?: unknown;

  constructor(code: string, message: string, status: number, requestId?: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    this.details = details;
  }
}

let cachedCsrfToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  cachedCsrfToken = token;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

async function ensureCsrfToken(): Promise<string> {
  if (cachedCsrfToken) return cachedCsrfToken;
  const res = await fetch("/v1/auth/csrf", {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) {
    throw await parseError(res);
  }
  const data = (await res.json()) as { csrf_token?: string };
  cachedCsrfToken = data.csrf_token ?? "";
  return cachedCsrfToken;
}

async function parseError(res: Response): Promise<ApiError> {
  const headerReqId = res.headers.get("X-Request-Id") ?? undefined;
  try {
    const data = (await res.json()) as ApiErrorPayload;
    const code = data?.error?.code ?? `HTTP_${res.status}`;
    const message = data?.error?.message ?? res.statusText ?? `HTTP ${res.status}`;
    return new ApiError(code, message, res.status, data?.request_id ?? headerReqId, data?.error?.details);
  } catch {
    return new ApiError(`HTTP_${res.status}`, res.statusText || `HTTP ${res.status}`, res.status, headerReqId);
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  skipCsrf?: boolean;
  skipUnauthorizedRedirect?: boolean;
  signal?: AbortSignal;
}

export async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? "GET";
  const needsCsrf = !opts.skipCsrf && method !== "GET";

  const run = async (retryCsrf: boolean): Promise<T> => {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (needsCsrf) {
      const token = await ensureCsrfToken();
      if (token) headers["X-CSRF-Token"] = token;
    }

    const res = await fetch(path, {
      method,
      credentials: "include",
      cache: "no-store",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });

    if (res.status === 403 && needsCsrf && retryCsrf) {
      const err = await parseError(res);
      if (err.code.includes("CSRF")) {
        cachedCsrfToken = null;
        return run(false);
      }
      throw err;
    }

    if (res.status === 401 && !opts.skipUnauthorizedRedirect) {
      cachedCsrfToken = null;
      onUnauthorized?.();
    }

    if (!res.ok) {
      throw await parseError(res);
    }

    return (await res.json()) as T;
  };

  return run(true);
}

export function encodePathSegments(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}
