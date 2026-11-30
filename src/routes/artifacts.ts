import type { Env, ControlDO, NodeRecord } from "../do/ControlDO";
import { AppError, json } from "../lib/errors";
import { OP, MAX_ARTIFACT_CHUNK } from "../lib/constants";
import { requireFullSession } from "./auth";

/** Build a signed public artifact URL. Called by tool-result decoration and admin API. */
export async function signArtifactUrl(
  control: DurableObjectStub<ControlDO>,
  publicUrl: string,
  node: NodeRecord,
  artifactId: string,
  filename: string,
  sha: string,
  expiresAt: string,
): Promise<string> {
  const expires = String(Math.floor(Date.parse(expiresAt) / 1000));
  const sig = await control.artifactSignature(node.id, artifactId, filename, sha, expires);
  const base = (publicUrl || "https://localhost").replace(/\/$/, "");
  return `${base}/artifacts/public/${encodeURIComponent(node.public_id)}/${encodeURIComponent(artifactId)}/${encodeURIComponent(filename)}?expires=${expires}&sha256=${sha}&sig=${sig}`;
}

/** Admin endpoint: sign an artifact URL for a node's artifact. */
export async function handleArtifactSign(request: Request, control: DurableObjectStub<ControlDO>, publicUrl: string): Promise<Response> {
  await requireFullSession(request, control);
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const nodeId = String(body.node_id ?? "");
  const artifactId = String(body.artifact_id ?? "");
  const filename = String(body.filename ?? "file");
  const sha = String(body.sha256 ?? "");
  const ttl = Math.min(Number(body.ttl_seconds ?? 3600), 86400);
  if (!nodeId || !artifactId || !/^[0-9a-f]{64}$/i.test(sha)) throw new AppError("VALIDATION", "invalid artifact params", 400);
  const node = await control.getNode(nodeId);
  if (!node) throw new AppError("AGENTDOCK_NODE_NOT_FOUND", "node not found", 404);
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  const url = await signArtifactUrl(control, publicUrl, node, artifactId, filename, sha, expiresAt);
  return json({ ok: true, url, expires_at: expiresAt });
}

/**
 * Public signed artifact download. Verifies HMAC, then streams chunks from the
 * node via artifact.read RPC, validating offset/size/sha before returning bytes.
 */
export async function handleArtifactDownload(
  request: Request,
  env: Env,
  control: DurableObjectStub<ControlDO>,
  nodeId: string,
  artifactId: string,
  filename: string,
): Promise<Response> {
  const url = new URL(request.url);
  const expires = url.searchParams.get("expires") ?? "";
  const sha = url.searchParams.get("sha256") ?? "";
  const sig = url.searchParams.get("sig") ?? "";
  const node = await control.getNode(nodeId);
  if (!node || !(await control.verifyArtifactSignature(node.id, artifactId, filename, sha, expires, sig))) {
    throw new AppError("NOT_FOUND", "invalid or expired artifact signature", 404);
  }

  const stub = env.NODE.get(env.NODE.idFromName(node.id));
  let all: Uint8Array | null = null;
  let offset = 0;
  let total = 0;
  let expectedSize = -1;
  // Single-buffer SHA verification requires fitting in Workers' 128 MiB isolate RAM.
  const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
  let iterations = 0;
  const maxIterations = Math.ceil(MAX_BUFFER_BYTES / MAX_ARTIFACT_CHUNK) + 10;

  while (iterations++ < maxIterations) {
    const res = await stub.invoke(OP.ARTIFACT_READ, { artifact_id: artifactId, offset, max_bytes: MAX_ARTIFACT_CHUNK }, { timeoutMs: 30_000 }) as any;
    if (!res || res.offset !== offset) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact chunk offset mismatch", 502);
    if (expectedSize < 0) {
      if (typeof res.size_bytes !== "number" || res.size_bytes < 0 || !Number.isInteger(res.size_bytes)) {
        throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact invalid size_bytes", 502);
      }
      if (res.size_bytes > MAX_BUFFER_BYTES) {
        throw new AppError("VALIDATION", "artifact exceeds Workers 64 MiB buffer limit", 413);
      }
      expectedSize = res.size_bytes;
      if (res.sha256 && res.sha256.toLowerCase() !== sha.toLowerCase()) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact sha mismatch", 502);
      all = new Uint8Array(expectedSize);
    } else if (res.size_bytes !== expectedSize) {
      throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact size changed", 502);
    }
    const data = decodeBase64(String(res.data_base64 ?? ""));
    if (res.offset + data.length !== res.next_offset) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact next_offset mismatch", 502);
    total += data.length;
    if (total > MAX_BUFFER_BYTES || offset + data.length > expectedSize) {
      throw new AppError("VALIDATION", "artifact too large", 413);
    }
    all!.set(data, offset);
    offset = res.next_offset;
    if (res.eof) {
      if (offset !== expectedSize) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact eof before size", 502);
      break;
    }
    if (data.length === 0) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact stream stalled", 502);
  }

  if (!all) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact empty response", 502);

  // Verify final SHA over all bytes before releasing.
  const digest = await crypto.subtle.digest("SHA-256", all as BufferSource);
  let hex = "";
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, "0");
  if (hex !== sha.toLowerCase()) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "artifact final sha mismatch", 502);

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: { "Content-Length": String(all.length), "Content-Disposition": `attachment; filename="${sanitizeFilename(filename)}"` } });
  }
  return new Response(all, { status: 200, headers: {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${sanitizeFilename(filename)}"`,
    "Cache-Control": "private, no-store",
  }});
}

function decodeBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function sanitizeFilename(s: string): string {
  return s.replace(/[^\w.\-]/g, "_").slice(0, 200);
}
