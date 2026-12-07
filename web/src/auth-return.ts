/**
 * Safe handling of the `return_to` value that the worker attaches when it
 * bounces an unauthenticated request to /login (mirrors `safeReturnTo` in the
 * Go edition's `internal/httpx/auth.go`).
 *
 * The value is only ever used for a same-origin navigation, so it must be a
 * site-absolute path: no scheme, no host, no protocol-relative `//`, no CR/LF.
 */

export const DEFAULT_RETURN_TO = "/";

export function safeReturnTo(value: string | null | undefined, fallback = DEFAULT_RETURN_TO): string {
  const raw = (value ?? "").trim();
  if (raw === "" || !raw.startsWith("/") || raw.startsWith("//") || /[\r\n]/.test(raw)) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(raw, window.location.origin);
  } catch {
    return fallback;
  }
  if (parsed.origin !== window.location.origin) return fallback;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** Read `return_to` from the current document's query string. */
export function currentReturnTo(fallback = DEFAULT_RETURN_TO): string {
  return safeReturnTo(new URLSearchParams(window.location.search).get("return_to"), fallback);
}
