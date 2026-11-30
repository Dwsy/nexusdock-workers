import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { MSG, OP, PROTOCOL_VERSION } from "../src/lib/constants";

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

let mcpToken = "";
let adminCookie = "";

interface NodeHarness {
  nodeId: string;
  publicId: string;
  client: WebSocket;
  close: () => void;
}

const MANUAL_TOOL_DESCRIPTORS = [
  {
    name: "read_file",
    description: "Read local file",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "llm_wait",
    title: "Wait or inspect manual turn",
    description: "Claim/poll turn, slice history, or load prompt/schemas.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["wait", "history", "prompt"] },
        request_id: { type: "string" },
        session_id: { type: "string" },
        wait_ms: { type: "integer" },
      },
    },
  },
  {
    name: "llm_submit",
    title: "Submit manual LLM events",
    description: "Stream manual output events to /v1/responses SSE.",
    inputSchema: {
      type: "object",
      required: ["events"],
      properties: {
        request_id: { type: "string" },
        events: { type: "array", items: { type: "object" } },
        wait_ms: { type: "integer" },
      },
    },
  },
];

async function connectManualNode(
  deviceId: string,
  handler: (msg: { type: string; request_id?: string; operation?: string; arguments?: any }, ws: WebSocket) => void | Promise<void>,
): Promise<NodeHarness> {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Manual Node " + deviceId.slice(-4));
  const nodeId = paired.node.id as string;

  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const wsRes = await stub.fetch(new Request("https://example.com", { headers: { Upgrade: "websocket", "X-Node-Id": nodeId } }));
  const client = wsRes.webSocket!;
  client.accept();

  const readyP = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting node.ready")), 3000);
    client.addEventListener("message", (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === MSG.NODE_READY) {
        clearTimeout(timer);
        resolve();
        return;
      }
      if (m.type === MSG.TOOL_INVOKE) {
        void handler(m, client);
      }
    });
  });

  client.send(JSON.stringify({
    type: MSG.NODE_HELLO,
    protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: deviceId,
      version: "0.9.0",
      protocol_version: PROTOCOL_VERSION,
      os: "darwin",
      arch: "arm64",
      capabilities: ["read_file", "llm_wait", "llm_submit"],
      bridge_capabilities: ["bridge.runtime.request.v1"],
      tool_contract_hash: "sha256:manual-test-" + deviceId,
      tools: MANUAL_TOOL_DESCRIPTORS,
      ui_resources: [],
    },
  }));
  await readyP;

  return {
    nodeId,
    publicId: paired.node.public_id,
    client,
    close: () => { try { client.close(1000, "test done"); } catch { /* ignore */ } },
  };
}

async function mcpRpc(path: string, method: string, params: Record<string, unknown> = {}, bearer = mcpToken): Promise<any> {
  const res = await call(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return res.json();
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
  mcpToken = ((await (await call("/v1/settings/mcp-token", { headers: { Cookie: adminCookie } })).json()) as { token: string }).token;
});

it("/mcp/manual exposes only llm_wait & llm_submit, supports single-node auto-routing, pinned routes, and >8s timeouts", async () => {
  const calls: { op: string; args: any }[] = [];
  const node = await connectManualNode("manual-dev-" + Math.random().toString(36).slice(2, 8), (msg, ws) => {
    calls.push({ op: msg.operation ?? "", args: msg.arguments });
    if (msg.operation === OP.TOOL_CALL) {
      const toolName = msg.arguments?.tool;
      if (toolName === "llm_wait" && msg.arguments?.arguments?.wait_ms === 12000) {
        // Deliberately exceed default 8s INVOKE_TIMEOUT_MS to prove dynamic long-poll timeout works.
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: MSG.TOOL_RESULT,
            request_id: msg.request_id,
            result: {
              isError: false,
              content: [
                { type: "text", text: JSON.stringify({ status: "claimed", action: "wait", turn: { request_id: "req_1" } }) },
                { type: "image", data: "AQID", mimeType: "image/png" },
              ],
            },
          }));
        }, 8300);
        return;
      }
      ws.send(JSON.stringify({
        type: MSG.TOOL_RESULT,
        request_id: msg.request_id,
        result: { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true, tool: toolName }) }] },
      }));
    } else if (msg.operation === OP.RUNTIME_REQUEST) {
      ws.send(JSON.stringify({
        type: MSG.TOOL_RESULT,
        request_id: msg.request_id,
        result: {
          ok: true,
          path: msg.arguments?.path,
          method: msg.arguments?.method,
          body: msg.arguments?.body,
        },
      }));
    }
  });

  try {
    // 1. initialize returns compact manual bridge instructions.
    const init = await mcpRpc("/mcp/manual", "initialize", {});
    expect(init.result.serverInfo.name).toBe("nexusdock-manual-llm");
    expect(init.result.instructions).toContain("llm_wait");
    expect(init.result.instructions).toContain("llm_submit");

    // 2. /mcp/manual tools/list exposes ONLY the 2 manual tools (not read_file or 7 Nexus tools).
    const list = await mcpRpc("/mcp/manual", "tools/list", {});
    const tools = list.result.tools as Record<string, any>[];
    expect(tools.map((t) => t.name)).toEqual(["llm_submit", "llm_wait"]);
    const waitTool = tools.find((t) => t.name === "llm_wait")!;
    // Single node: node_id stays optional so copied single-tool prompt works verbatim.
    expect(waitTool.inputSchema.properties.node_id.enum).toEqual([node.publicId]);
    expect(waitTool.inputSchema.required).toEqual([]);

    // 3. Pinned endpoint omits node_id from inputSchema completely.
    const pinnedList = await mcpRpc(`/mcp/manual/nodes/${encodeURIComponent(node.publicId)}`, "tools/list", {});
    const pinnedWait = (pinnedList.result.tools as Record<string, any>[]).find((t) => t.name === "llm_wait")!;
    expect(pinnedWait.inputSchema.properties.node_id).toBeUndefined();

    // 4. Reject non-manual tools cleanly on /mcp/manual.
    const rejected = await mcpRpc("/mcp/manual", "tools/call", { name: "read_file", arguments: { path: "README.md" } });
    expect(rejected.result.isError).toBe(true);
    expect(rejected.result.content[0].text).toContain("only llm_wait and llm_submit");

    // 5. Call llm_wait WITHOUT node_id (auto-routed!) AND test >8s wait survival + ImageContent preservation!
    const waitRes = await mcpRpc("/mcp/manual", "tools/call", { name: "llm_wait", arguments: { wait_ms: 12000 } });
    expect(waitRes.result.isError).toBe(false);
    expect(waitRes.result.content).toHaveLength(2);
    expect(waitRes.result.content[1]).toEqual({ type: "image", data: "AQID", mimeType: "image/png" });

    // 6. Standard /mcp advertises the tools. A pinned public route also accepts the old ID.
    const mainList = await mcpRpc("/mcp", "tools/list", {});
    const mainNames = (mainList.result.tools as Record<string, any>[]).map((t) => t.name);
    expect(mainNames).toContain("llm_wait");
    expect(mainNames).toContain("llm_submit");
    expect(mainNames).toContain("read_file");

    const subRes = await mcpRpc(`/mcp/manual/nodes/${node.publicId}`, "tools/call", {
      name: "llm_submit",
      arguments: {
        node_id: node.nodeId,
        request_id: "req_1",
        events: [{ type: "text", text: "done" }, { type: "done", reason: "stop" }],
      },
    });
    expect(subRes.result.isError).toBe(false);
    expect(JSON.parse(subRes.result.content[0].text).tool).toBe("llm_submit");

    // 7. Control proxy: inspect queue, live toggle, and cancel request over /v1/runtime/nodes/:id/manual-llm*.
    const qRes = await call(`/v1/runtime/nodes/${encodeURIComponent(node.nodeId)}/manual-llm`, {
      headers: { Cookie: adminCookie },
    });
    expect(qRes.status).toBe(200);
    expect((await qRes.json() as any).path).toBe("/internal/runtime/manual-llm");

    const toggleRes = await call(`/v1/runtime/nodes/${encodeURIComponent(node.nodeId)}/manual-llm/toggle`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, persist: true }),
    });
    expect(toggleRes.status).toBe(200);
    const toggleJson = await toggleRes.json() as any;
    expect(toggleJson.path).toBe("/internal/runtime/manual-llm/toggle");
    expect(toggleJson.body).toEqual({ enabled: true, persist: true });

    const cancelRes = await call(`/v1/runtime/nodes/${encodeURIComponent(node.nodeId)}/manual-llm/cancel`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: "req_1", reason: "stop from nexus" }),
    });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json() as any).path).toBe("/internal/runtime/manual-llm/cancel");
  } finally {
    node.close();
  }
}, 15_000);

it("supports OAuth protected resource discovery and PKCE tokens for /mcp/manual", async () => {
  const unauth = await call("/mcp/manual", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("WWW-Authenticate")).toContain("/.well-known/oauth-protected-resource/mcp/manual");

  const metaRes = await call("/.well-known/oauth-protected-resource/mcp/manual");
  expect(metaRes.status).toBe(200);
  const meta = await metaRes.json() as { resource: string; authorization_servers: string[] };
  expect(meta.resource).toBe(`${BASE}/mcp/manual`);

  // Register client + authorize with resource=/mcp/manual + exchange token.
  const regRes = await call("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Manual OAuth Client", redirect_uris: ["https://client.example/cb"] }),
  });
  expect(regRes.status).toBe(200);
  const clientId = ((await regRes.json()) as { client_id: string }).client_id;

  const verifier = "verifier-secret-value-with-at-least-43-characters-0001";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  const challenge = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  const authGet = await call(
    `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${BASE}/mcp/manual`)}&scope=mcp&state=st_1`,
    { headers: { Cookie: adminCookie } },
  );
  expect(authGet.status).toBe(200);
  const html = await authGet.text();
  const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
  expect(csrfMatch?.[1]).toBeTruthy();

  const authPost = await call("/oauth/authorize", {
    method: "POST",
    headers: {
      Cookie: adminCookie,
      Origin: BASE,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${BASE}/mcp/manual`,
      scope: "mcp",
      state: "st_1",
      csrf_token: csrfMatch![1],
      decision: "allow",
    }).toString(),
  });
  expect(authPost.status).toBe(302);
  const code = new URL(authPost.headers.get("Location")!).searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tokRes = await call("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: "https://client.example/cb",
      code_verifier: verifier,
      resource: `${BASE}/mcp/manual`,
    }).toString(),
  });
  expect(tokRes.status).toBe(200);
  const accessToken = ((await tokRes.json()) as { access_token: string }).access_token;

  const pingRes = await mcpRpc("/mcp/manual", "ping", {}, accessToken);
  expect(pingRes.result).toEqual({});
});
