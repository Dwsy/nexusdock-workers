/**
 * Structured application error that survives Durable Object RPC boundaries.
 *
 * workerd serializes a DO-thrown error to `{ remote: true }` and sets the
 * client-side message to `${err.name}: ${err.message}` — all custom properties
 * are lost. So we encode code/status/details into the Error `name` itself as a
 * JSON marker; the router decodes it. No message-text mapping table needed.
 */
const NAME_PREFIX = "NXErr:";

export class AppError extends Error {
  /** Human-readable message (never contains the internal marker). */
  readonly publicMessage: string;

  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    // Name carries a self-describing payload so it survives DO RPC serialization.
    super(message);
    this.publicMessage = message;
    this.name = NAME_PREFIX + JSON.stringify({ code, status, details });
  }
}

/** Reconstruct an AppError thrown across a DO RPC boundary. */
export function fromRpcError(err: unknown): AppError | null {
  // Same-realm AppError (not crossed a boundary).
  if (err instanceof AppError) return err;

  // Direct object with our fields (rare).
  if (err && typeof err === "object" && "code" in err && "status" in err && "message" in err) {
    const e = err as Record<string, unknown>;
    if (typeof e.code === "string" && typeof e.status === "number" && typeof e.message === "string") {
      return new AppError(e.code, e.message, e.status, e.details as Record<string, unknown> | undefined);
    }
  }

  // DO RPC: message = `${name}: ${message}` where name embeds our JSON marker.
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const idx = msg.indexOf(NAME_PREFIX);
  if (idx >= 0) {
    const rest = msg.slice(idx + NAME_PREFIX.length);
    // Payload runs until the first `": "` that workerd appends before the message.
    const end = rest.indexOf(": ");
    const jsonStr = end >= 0 ? rest.slice(0, end) : rest;
    try {
      const p = JSON.parse(jsonStr) as { code: string; status: number; details?: Record<string, unknown> };
      if (p.code && p.status) {
        const publicMsg = end >= 0 ? rest.slice(end + 2) : p.code;
        return new AppError(p.code, publicMsg, p.status, p.details);
      }
    } catch {
      // fall through
    }
  }
  return null;
}

export function errorBody(err: unknown, requestId?: string): { status: number; body: unknown } {
  const app = fromRpcError(err);
  if (app) {
    return {
      status: app.status,
      body: {
        ok: false,
        error: { code: app.code, message: app.publicMessage, ...(app.details ? { details: app.details } : {}) },
        ...(requestId ? { request_id: requestId } : {}),
      },
    };
  }
  const message = err instanceof Error ? err.message : "internal error";
  return {
    status: 500,
    body: {
      ok: false,
      error: { code: "INTERNAL", message },
      ...(requestId ? { request_id: requestId } : {}),
    },
  };
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function jsonError(err: unknown, requestId?: string): Response {
  const { status, body } = errorBody(err, requestId);
  return json(body, status);
}

export const Errors = {
  validation: (msg: string, details?: Record<string, unknown>) => new AppError("VALIDATION", msg, 400, details),
  unauthorized: (msg = "unauthorized") => new AppError("UNAUTHORIZED", msg, 401),
  forbidden: (msg = "forbidden") => new AppError("FORBIDDEN", msg, 403),
  notFound: (msg = "not found") => new AppError("NOT_FOUND", msg, 404),
  conflict: (code: string, msg: string, details?: Record<string, unknown>) => new AppError(code, msg, 409, details),
  internal: (msg = "internal error") => new AppError("INTERNAL", msg, 500),
  unavailable: (code: string, msg: string) => new AppError(code, msg, 503),
  pairingInvalid: () => new AppError("AGENTDOCK_PAIRING_CODE_INVALID", "pairing code invalid or expired", 401),
  nodeNotFound: () => new AppError("AGENTDOCK_NODE_NOT_FOUND", "node not found", 404),
  nodeOffline: (code = "AGENTDOCK_CONNECTION_UNAVAILABLE") => new AppError(code, "node offline", 503),
} as const;
