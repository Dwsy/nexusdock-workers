import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { MSG, PROTOCOL_VERSION } from "../src/lib/constants";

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

let adminCookie = "";
let csrfToken = "";

function adminHeaders(): Record<string, string> {
  return { Cookie: adminCookie, "X-CSRF-Token": csrfToken, Origin: BASE, "Content-Type": "application/json" };
}
function jsonHeaders(): Record<string, string> {
  return { Cookie: adminCookie, "X-CSRF-Token": csrfToken, Origin: BASE, "Content-Type": "application/json" };
}

interface ClientHarness {
  nodeId: string;
  publicId: string;
  deviceToken: string;
  client: WebSocket;
  waitFor: (type: string) => Promise<any>;
}

/** Pair a node, open its WebSocket, and complete the handshake. */
async function connectNode(deviceId: string, capabilities: string[]): Promise<ClientHarness> {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Parity Node");
  const nodeId = paired.node.id as string;

  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const wsRes = await stub.fetch(new Request("https://example.com", { headers: { Upgrade: "websocket", "X-Node-Id": nodeId } }));
  const client = wsRes.webSocket!;
  client.accept();
  const waitFor = (type: string): Promise<any> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout " + type)), 3000);
    const h = (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === type) { clearTimeout(timer); client.removeEventListener("message", h); resolve(m); }
    };
    client.addEventListener("message", h);
  });

  const readyP = waitFor(MSG.NODE_READY);
  client.send(JSON.stringify({
    type: MSG.NODE_HELLO, protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: deviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION, os: "linux", arch: "x64",
      capabilities, bridge_capabilities: ["bridge.runtime.request.v1"], tool_contract_hash: "",
      tools: [], ui_resources: [],
    },
  }));
  await readyP;
  return { nodeId, publicId: paired.node.public_id, deviceToken: paired.device_token, client, waitFor };
}

beforeAll(async () => {
  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as { initialized: boolean }).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  const login = await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  adminCookie = cookieFrom(login);
  csrfToken = ((await login.json()) as { session: { csrf_token: string } }).session.csrf_token;
});

it("evolution lifecycle: device transition, idempotency, and admin list/detail", async () => {
  const node = await connectNode("evo-device-" + Math.random().toString(36).slice(2, 8), ["runtime.request"]);
  const evolutionId = "evo_" + Array.from({ length: 16 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const identity = {
    evolution_id: evolutionId,
    title: "Deploy gateway rollback",
    statement: "Roll back the gateway before rotating certificates.",
    type: "runbook",
    scope: "project",
    project: "nexusdock",
  };
  const transition = (body: Record<string, unknown>): Promise<Response> => call("/internal/recall/lifecycle/transition", {
    method: "POST",
    headers: { Authorization: `Bearer ${node.deviceToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const created = await transition({
    operation_id: "op_create_0001", expected_revision: 0, policy_version: "2026-01",
    next_state: "provisional", record: { ...identity, revision: 0, support_count: 0, contradict_count: 0, status: "", policy_version: "" },
  });
  expect(created.status).toBe(200);
  const createdBody = await created.json() as any;
  expect(createdBody.record.revision).toBe(1);
  expect(createdBody.record.status).toBe("provisional");
  expect(createdBody.idempotent).toBe(false);

  // Replaying the same operation is idempotent, not a revision conflict.
  const replay = await transition({
    operation_id: "op_create_0001", expected_revision: 0, policy_version: "2026-01",
    next_state: "provisional", record: { ...identity, revision: 0, support_count: 0, contradict_count: 0 },
  });
  expect(replay.status).toBe(200);
  expect((await replay.json() as any).idempotent).toBe(true);

  const activated = await transition({
    operation_id: "op_activate_0002", expected_revision: 1, policy_version: "2026-01", next_state: "active",
    record: { ...identity, revision: 0, support_count: 1, contradict_count: 0 },
  });
  expect(activated.status).toBe(200);
  expect((await activated.json() as any).record.revision).toBe(2);

  // Stale revision and changed policy version are distinct conflicts.
  const stale = await transition({
    operation_id: "op_activate_0003", expected_revision: 1, policy_version: "2026-01", next_state: "active",
    record: { ...identity, revision: 0, support_count: 1, contradict_count: 0 },
  });
  expect(stale.status).toBe(409);
  expect(((await stale.json()) as any).error.code).toBe("LIFECYCLE_REVISION_CONFLICT");

  const policyDrift = await transition({
    operation_id: "op_activate_0004", expected_revision: 2, policy_version: "2027-01", next_state: "verified",
    record: { ...identity, revision: 0, support_count: 1, contradict_count: 0 },
  });
  expect(policyDrift.status).toBe(409);
  expect(((await policyDrift.json()) as any).error.code).toBe("LIFECYCLE_POLICY_VERSION_CONFLICT");

  // Malformed identity is a validation failure, not a 500.
  const invalid = await transition({
    operation_id: "op_activate_0005", expected_revision: 2, policy_version: "2026-01", next_state: "verified",
    record: { ...identity, evolution_id: "not-an-evolution-id", revision: 0, support_count: 0, contradict_count: 0 },
  });
  expect(invalid.status).toBe(400);
  expect(((await invalid.json()) as any).error.code).toBe("LIFECYCLE_TRANSITION_FAILED");

  // Device token is required.
  const anonymous = await call("/internal/recall/lifecycle/transition", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  expect(anonymous.status).toBe(401);

  const list = await call("/v1/evolution/lifecycle", { headers: { Cookie: adminCookie } });
  expect(list.status).toBe(200);
  const listBody = await list.json() as any;
  const summary = (listBody.records as any[]).find((r) => r.evolution_id === evolutionId);
  expect(summary).toBeTruthy();
  expect(summary.status).toBe("active");
  expect(summary.evidence_count).toBe(0);
  expect(listBody.count).toBe(listBody.records.length);

  const detail = await call("/v1/evolution/lifecycle/" + evolutionId, { headers: { Cookie: adminCookie } });
  expect(detail.status).toBe(200);
  const detailBody = await detail.json() as any;
  expect(detailBody.record.policy_version).toBe("2026-01");
  expect(detailBody.record.created_at).toBeTruthy();

  const missing = await call("/v1/evolution/lifecycle/evo_ffffffffffffffff", { headers: { Cookie: adminCookie } });
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as any).error.code).toBe("EVOLUTION_NOT_FOUND");

  node.client.close();
});

it("recall card capture returns a reviewable plan without writing", async () => {
  const capture = await call("/v1/recall/cards/capture", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({
      title: "Parity capture card", type: "runbook", project: "nexusdock",
      content: "Always drain the queue before restarting the worker to avoid message loss.",
      summary: "drain before restart",
    }),
  });
  expect(capture.status).toBe(200);
  const body = await capture.json() as any;
  expect(body.ok).toBe(true);
  expect(body.card.path.startsWith("recall/managed/cards/")).toBe(true);
  expect(body.capture_plan.auto_write).toBe(false);
  expect(body.capture_plan.needs_review).toBe(true);
  expect(body.capture_plan.write_endpoint).toBe("POST /v1/recall/cards");
  expect(typeof body.similar_count).toBe("number");

  // Nothing was written by a capture.
  const read = await call("/v1/recall/" + encodeURIComponent(body.card.path), { headers: { Cookie: adminCookie } });
  expect(read.status).toBe(404);

  const invalid = await call("/v1/recall/cards/capture", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ type: "not-a-card-type", content: "x" }),
  });
  expect(invalid.status).toBe(400);
});

it("private notes maintenance re-encrypts and rejects unknown actions", async () => {
  const write = await call("/v1/private-notes/write", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ path: "maint/parity.md", title: "Maintenance note", content: "---\ntitle: Maintenance note\n---\nbody", confirmed: true, overwrite: true }),
  });
  expect(write.status).toBe(200);
  const writeBody = await write.json() as any;
  expect(writeBody.path).toBe("private-notes/maint/parity.md");
  expect(writeBody.algorithm).toBe("AES-GCM-256");

  const sync = await call("/v1/private-notes/maintenance", {
    method: "POST", headers: jsonHeaders(), body: JSON.stringify({ action: "sync-encrypted" }),
  });
  expect(sync.status).toBe(200);
  const syncBody = await sync.json() as any;
  expect(syncBody.encrypted_count).toBeGreaterThanOrEqual(1);
  expect(syncBody.root).toBe("recall-do://private-notes");

  const init = await call("/v1/private-notes/maintenance", {
    method: "POST", headers: jsonHeaders(), body: JSON.stringify({ action: "init" }),
  });
  expect(init.status).toBe(200);
  expect(((await init.json()) as any).identity_created).toBe(false);

  const bad = await call("/v1/private-notes/maintenance", {
    method: "POST", headers: jsonHeaders(), body: JSON.stringify({ action: "rotate-random" }),
  });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as any).error.code).toBe("INVALID_PRIVATE_NOTE_MAINTENANCE_ACTION");

  const unconfirmedWrite = await call("/v1/private-notes/write", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ path: "maint/other.md", content: "---\ntitle: Other\n---\nx" }),
  });
  expect(unconfirmedWrite.status).toBe(400);
  expect(((await unconfirmedWrite.json()) as any).error.code).toBe("CONFIRMATION_NEEDED");
});

it("vector index and embedding reindex endpoints answer explicitly instead of pretending", async () => {
  const vectorIndex = await call("/v1/workflow-templates/vector-index", { headers: { Cookie: adminCookie } });
  expect(vectorIndex.status).toBe(501);
  expect(((await vectorIndex.json()) as any).error.code).toBe("WORKFLOW_VECTOR_INDEX_UNSUPPORTED");

  const workflowReindex = await call("/v1/workflow-templates/reindex", {
    method: "POST", headers: jsonHeaders(), body: "{}",
  });
  expect(workflowReindex.status).toBe(501);
  expect(((await workflowReindex.json()) as any).error.code).toBe("WORKFLOW_VECTOR_INDEX_UNSUPPORTED");

  const embeddingReindex = await call("/v1/embeddings/reindex", {
    method: "POST", headers: jsonHeaders(), body: "{}",
  });
  expect(embeddingReindex.status).toBe(501);
  expect(((await embeddingReindex.json()) as any).error.code).toBe("EMBEDDING_REINDEX_UNSUPPORTED");
});

it("AI connection tests report unconfigured services without failing the request", async () => {
  const embedding = await call("/v1/settings/ai/test/embedding", { method: "POST", headers: adminHeaders(), body: "{}" });
  expect(embedding.status).toBe(200);
  const embeddingBody = await embedding.json() as any;
  expect(embeddingBody.target).toBe("embedding");
  expect(embeddingBody.ok).toBe(false);
  expect(typeof embeddingBody.message).toBe("string");
  expect(embeddingBody.latency_ms).toBeGreaterThanOrEqual(0);

  const stage3 = await call("/v1/settings/ai/test/stage3", { method: "POST", headers: adminHeaders(), body: "{}" });
  expect(stage3.status).toBe(200);
  const stage3Body = await stage3.json() as any;
  expect(stage3Body.target).toBe("stage3");
  expect(stage3Body.ok).toBe(false);
  expect(typeof stage3Body.message).toBe("string");

  const anonymous = await call("/v1/settings/ai/test/stage3", { method: "POST", body: "{}" });
  expect(anonymous.status).toBe(401);
});

it("MCP OAuth node callback validates parameters and forwards to the node", async () => {
  const node = await connectNode("oauth-device-" + Math.random().toString(36).slice(2, 8), ["runtime.request"]);

  const missingState = await call("/oauth/mcp/nodes/" + node.nodeId + "/callback?code=abc");
  expect(missingState.status).toBe(400);
  expect(((await missingState.json()) as any).error.code).toBe("INVALID_MCP_AUTH_CALLBACK");

  const bothCodeAndError = await call("/oauth/mcp/nodes/" + node.nodeId + "/callback?state=s&code=a&error=denied");
  expect(bothCodeAndError.status).toBe(400);

  const wrongNode = await call("/oauth/mcp/nodes/node_missing/callback?state=s&code=a");
  expect(wrongNode.status).toBe(404);

  const invokeP = node.waitFor(MSG.TOOL_INVOKE);
  const callbackP = call("/oauth/mcp/nodes/" + node.publicId + "/callback?state=state-1&code=code-1&iss=https%3A%2F%2Fid.example");
  const invoke = await invokeP;
  expect(invoke.operation).toBe("runtime.request");
  expect(invoke.arguments.method).toBe("POST");
  expect(invoke.arguments.path).toBe("/internal/runtime/mcp/oauth/callback");
  // The callback route shares the runtime.request assembly, so headers ride along.
  // D23: headers is a snapshot of the client's request — nothing is invented for
  // it, so a client that sent no content-type contributes no content-type.
  expect(invoke.arguments.headers).not.toHaveProperty("content-type");
  expect(invoke.arguments.headers).not.toHaveProperty("cookie");
  expect(invoke.arguments.body).toEqual({
    state: "state-1", code: "code-1", iss: "https://id.example", error: "", error_description: "",
  });

  node.client.send(JSON.stringify({ type: MSG.TOOL_RESULT, request_id: invoke.request_id, result: { ok: true } }));
  const callback = await callbackP;
  expect(callback.status).toBe(200);
  expect(callback.headers.get("Cache-Control")).toBe("no-store");
  expect(await callback.text()).toContain("授权信息已发送到 AgentDock");

  node.client.close();
});
