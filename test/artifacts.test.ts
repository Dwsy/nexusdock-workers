import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import type { Env } from "../src/do/ControlDO";
import { sha256Hex } from "../src/lib/util";
import { MSG, PROTOCOL_VERSION, OP } from "../src/lib/constants";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

function ctx(): ExecutionContext { return {} as ExecutionContext; }
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}
function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}
let cookie = "", csrf = "";

beforeAll(async () => {
  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as { initialized: boolean }).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  cookie = cookieFrom(await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }));
  csrf = ((await (await call("/v1/auth/csrf", { headers: { Cookie: cookie } })).json()) as { csrf_token: string }).csrf_token;
});
function hdrs(): Record<string, string> {
  return { Cookie: cookie, "X-CSRF-Token": csrf, Origin: BASE, "Content-Type": "application/json" };
}

it("signs an artifact URL and rejects tampered signatures", async () => {
  const control = (env as unknown as Env).CONTROL.getByName("global");
  const { code } = await control.createPairingCode();
  const { node } = await control.pair(code, "artifact-test-node", "Artifact test");
  const sha = await sha256Hex("hello artifact");
  const res = await call("/v1/artifacts/sign", {
    method: "POST", headers: hdrs(),
    body: JSON.stringify({ node_id: node.id, artifact_id: "art_1", filename: "out.txt", sha256: sha, ttl_seconds: 600 }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { url: string };
  expect(body.url).toContain(`/artifacts/public/${node.public_id}/art_1/out.txt`);
  expect(body.url).toContain("sig=");

  // Tamper sig -> public download 404.
  const bad = new URL(body.url.startsWith("http") ? body.url.replace("sig=", "sig=x") : BASE + body.url.replace("sig=", "sig=x"));
  const badRes = await call(bad.pathname + bad.search);
  expect(badRes.status).toBe(404);
});

it("artifact sign validates sha format", async () => {
  const res = await call("/v1/artifacts/sign", {
    method: "POST", headers: hdrs(),
    body: JSON.stringify({ node_id: "n", artifact_id: "a", sha256: "not-a-sha" }),
  });
  expect(res.status).toBe(400);
});

it("private note encrypted backup round-trips and verifies", async () => {
  const write = await call("/v1/private-notes/write", {
    method: "POST", headers: hdrs(),
    body: JSON.stringify({ path: "enc-note.md", content: "---\ntitle: Encrypted\ntags: secret\n---\nbackup this body", confirmed: true }),
  });
  expect(write.status).toBe(200);
  expect(((await write.json()) as any).encrypted).toBe(true);

  const status = await call("/v1/private-notes/status", { method: "POST", headers: hdrs(), body: "{}" });
  const s = await status.json() as any;
  expect(s.encrypted_backup_ok).toBe(true);
  expect(s.invalid).toBe(0);
  expect(s.stale).toBe(0);
});

it("full chunked artifact download validates SHA before returning bytes", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "art-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Artifact Node");
  const nodeId = paired.node.id as string;

  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const wsRes = await stub.fetch(new Request("https://example.com", { headers: { Upgrade: "websocket", "X-Node-Id": nodeId } }));
  const client = wsRes.webSocket!;
  client.accept();
  const waitFor = (type: string): Promise<any> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout " + type)), 4000);
    const h = (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === type) { clearTimeout(timer); client.removeEventListener("message", h); resolve(m); }
    };
    client.addEventListener("message", h);
  });
  const readyP = waitFor(MSG.NODE_READY);
  client.send(JSON.stringify({
    type: MSG.NODE_HELLO, protocol_version: PROTOCOL_VERSION,
    hello: { device_id: deviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION, os: "linux", arch: "x64",
      capabilities: ["artifact.read"], bridge_capabilities: ["bridge.artifact.read.v1"], tool_contract_hash: "", tools: [], ui_resources: [] },
  }));
  await readyP;

  const payload = "hello chunked artifact world";
  const sha = await sha256Hex(payload);
  const signRes = await call("/v1/artifacts/sign", {
    method: "POST", headers: hdrs(),
    body: JSON.stringify({ node_id: nodeId, artifact_id: "art_chunk", filename: "chunk.txt", sha256: sha }),
  });
  const { url } = await signRes.json() as { url: string };
  const parsed = new URL(url.startsWith("http") ? url : BASE + url);

  // Both the new URL and the old path for the same signed tuple reach the existing DO.
  expect(parsed.pathname).toBe(`/artifacts/public/${paired.node.public_id}/art_chunk/chunk.txt`);
  for (const path of [parsed.pathname, `/artifacts/public/${nodeId}/art_chunk/chunk.txt`]) {
    const download = call(path + parsed.search);
    const half = Math.ceil(payload.length / 2);
    for (const [offset, end] of [[0, half], [half, payload.length]]) {
      const read = await waitFor(MSG.TOOL_INVOKE);
      expect(read.operation).toBe(OP.ARTIFACT_READ);
      expect(read.arguments.offset).toBe(offset);
      client.send(JSON.stringify({
        type: MSG.TOOL_RESULT, request_id: read.request_id,
        result: { artifact_id: "art_chunk", filename: "chunk.txt", size_bytes: payload.length, sha256: sha,
          offset, next_offset: end, data_base64: btoa(payload.slice(offset, end)), eof: end === payload.length },
      }));
    }
    const res = await download;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(payload);
  }
  const expired = String(Math.floor(Date.now() / 1000) - 1);
  const signature = await control.artifactSignature(nodeId, "art_chunk", "chunk.txt", sha, expired);
  const expiredQuery = new URLSearchParams({ expires: expired, sha256: sha, sig: signature });
  expect((await call(`${parsed.pathname}?${expiredQuery}`)).status).toBe(404);
  client.close();
});
