import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

function ctx(): ExecutionContext {
  return {} as ExecutionContext;
}
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}
function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}
async function login(): Promise<{ cookie: string; csrf: string }> {
  const res = await call("/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  const cookie = cookieFrom(res);
  const csrf = ((await (await call("/v1/auth/csrf", { headers: { Cookie: cookie } })).json()) as { csrf_token: string }).csrf_token;
  return { cookie, csrf };
}

describe("P2 node pairing & registry", () => {
  let admin: { cookie: string; csrf: string };

  beforeAll(async () => {
    const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
    if (!(await status.json() as { initialized: boolean }).initialized) {
      await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: USER, password: PASS }),
      }), env, ctx());
    }
    admin = await login();
  });

  it("admin creates a one-time pairing code", async () => {
    const res = await call("/v1/runtime/nodes/pairing-codes", {
      method: "POST",
      headers: { Cookie: admin.cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; pairing: { code: string; expires_at: string } };
    expect(body.ok).toBe(true);
    expect(body.pairing.code).toMatch(/^pair_[A-Za-z0-9_-]+$/);
    expect(Date.parse(body.pairing.expires_at)).toBeGreaterThan(Date.now());
  });

  it("pairing requires admin session", async () => {
    const res = await call("/v1/runtime/nodes/pairing-codes", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("full pair flow: code -> device token -> node registered, code single-use", async () => {
    const codeRes = await call("/v1/runtime/nodes/pairing-codes", {
      method: "POST",
      headers: { Cookie: admin.cookie },
    });
    const { pairing } = (await codeRes.json()) as { pairing: { code: string } };
    const code = pairing.code;
    const deviceId = "macbook-" + Math.random().toString(36).slice(2, 8);

    const pairRes = await call("/v1/nodes/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, device_id: deviceId, name: "My Mac" }),
    });
    expect(pairRes.status).toBe(201); // protocol v0.9.0: PairPath answers 201 Created
    const paired = (await pairRes.json()) as { ok: boolean; node: { id: string; device_id: string }; device_token: string; connect_path: string };
    expect(paired.ok).toBe(true);
    expect(paired.node.device_id).toBe(deviceId);
    expect(paired.device_token).toMatch(/^nx_/);
    expect(paired.connect_path).toBe("/v1/nodes/connect");

    // Same code again -> 401 (single-use).
    const reuse = await call("/v1/nodes/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, device_id: "another-device-1", name: "Other" }),
    });
    expect(reuse.status).toBe(401);
    expect(((await reuse.json()) as { error: { code: string } }).error.code).toBe("AGENTDOCK_PAIRING_CODE_INVALID");

    // Node appears in list, initially offline.
    const list = (await (await call("/v1/runtime/nodes", { headers: { Cookie: admin.cookie } })).json()) as { nodes: { id: string; online: number }[] };
    const found = list.nodes.find((n) => n.id === paired.node.id);
    expect(found).toBeTruthy();
    expect(found!.online).toBe(0);
  });

  it("validates device_id and name", async () => {
    const codeRes = await call("/v1/runtime/nodes/pairing-codes", { method: "POST", headers: { Cookie: admin.cookie } });
    const { pairing } = (await codeRes.json()) as { pairing: { code: string } };
    const code = pairing.code;
    const bad = await call("/v1/nodes/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, device_id: "x", name: "ok" }),
    });
    expect(bad.status).toBe(400);
  });

  it("node CRUD: update and delete", async () => {
    const codeRes = await call("/v1/runtime/nodes/pairing-codes", { method: "POST", headers: { Cookie: admin.cookie } });
    const { pairing } = (await codeRes.json()) as { pairing: { code: string } };
    const code = pairing.code;
    const deviceId = "crud-device-" + Math.random().toString(36).slice(2, 6);
    const paired = (await (await call("/v1/nodes/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, device_id: deviceId, name: "Before" }),
    })).json()) as { node: { id: string } };
    const id = paired.node.id;

    const patched = await call(`/v1/runtime/nodes/${id}`, {
      method: "PATCH",
      headers: { Cookie: admin.cookie, "X-CSRF-Token": admin.csrf, Origin: BASE, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "After", enabled: false }),
    });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as { node: { name: string; enabled: number } };
    expect(patchedBody.node.name).toBe("After");
    expect(patchedBody.node.enabled).toBe(0);

    const deleted = await call(`/v1/runtime/nodes/${id}`, {
      method: "DELETE",
      headers: { Cookie: admin.cookie, "X-CSRF-Token": admin.csrf, Origin: BASE },
    });
    expect(deleted.status).toBe(200);
    const get = await call(`/v1/runtime/nodes/${id}`, { headers: { Cookie: admin.cookie } });
    expect(get.status).toBe(404);
  });

  it("direct DO: handshake updateHello persists capabilities", async () => {
    const codeRes = await call("/v1/runtime/nodes/pairing-codes", { method: "POST", headers: { Cookie: admin.cookie } });
    const { pairing } = (await codeRes.json()) as { pairing: { code: string } };
    const code = pairing.code;
    const deviceId = "hello-device-" + Math.random().toString(36).slice(2, 6);
    const paired = (await (await call("/v1/nodes/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, device_id: deviceId, name: "Hello Node" }),
    })).json()) as { node: { id: string } };

    const testEnv = env as any;
    const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
    await control.updateHello(paired.node.id, {
      device_id: deviceId,
      version: "0.9.0",
      protocol_version: "2",
      os: "darwin",
      arch: "arm64",
      capabilities: ["tool.call", "tool.call", "runtime.request"],
      bridge_capabilities: ["bridge.runtime.request.v1"],
      tool_contract_hash: "sha256:abc",
      tools: [{ name: "shell", inputSchema: {} }],
      ui_resources: [],
    });
    const node = (await control.getNode(paired.node.id)) as { capabilities: unknown[]; version: string };
    expect(node.version).toBe("0.9.0");
    expect((node.capabilities as string[]).length).toBe(2); // deduped
  });
});
