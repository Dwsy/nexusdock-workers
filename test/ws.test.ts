import { it, expect } from "vitest";
import { env } from "cloudflare:test";
import { PROTOCOL_VERSION, MSG, HEARTBEAT_MS } from "../src/lib/constants";

/**
 * P2 WebSocket handshake test. We drive the NodeDO directly: create a node in
 * ControlDO, then feed a WebSocket upgrade into NodeDO.fetch() and speak the
 * protocol from the client side.
 */
it("node handshake: node.hello -> node.ready, then heartbeat ack", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));

  // Create a paired node to satisfy updateHello's identity check.
  const deviceId = "ws-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "WS Node");
  const nodeId = paired.node.id as string;

  // Open a WebSocket to the NodeDO.
  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const req = new Request("https://example.com/v1/nodes/connect", {
    headers: { Upgrade: "websocket", "X-Node-Id": nodeId },
  });
  const res = await stub.fetch(req);
  expect(res.status).toBe(101);
  const client = res.webSocket!;
  client.accept();

  const nextMessage = (): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for ws message")), 3000);
      client.addEventListener("message", (ev: MessageEvent) => {
        clearTimeout(timer);
        try { resolve(JSON.parse(String(ev.data))); } catch (e) { reject(e); }
      }, { once: true });
    });

  // First frame must be node.hello.
  client.send(JSON.stringify({
    type: MSG.NODE_HELLO,
    protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: deviceId,
      version: "0.9.0",
      protocol_version: PROTOCOL_VERSION,
      os: "darwin",
      arch: "arm64",
      capabilities: ["tool.call"],
      bridge_capabilities: [],
      tool_contract_hash: "",
      tools: [],
      ui_resources: [],
    },
  }));
  const ready = (await nextMessage()) as { type: string; protocol_version: string; heartbeat_ms: number };
  expect(ready.type).toBe(MSG.NODE_READY);
  expect(ready.protocol_version).toBe(PROTOCOL_VERSION);
  expect(ready.heartbeat_ms).toBe(HEARTBEAT_MS);

  // Online state mirrored into ControlDO.
  const node = await control.getNode(nodeId);
  expect(node!.online).toBe(1);

  // Heartbeat gets an ack.
  client.send(JSON.stringify({ type: MSG.NODE_HEARTBEAT }));
  const ack = (await nextMessage()) as { type: string };
  expect(ack.type).toBe(MSG.NODE_HEARTBEAT);

  client.close();
});

it("alarm safety net does not kill a healthy socket (D14 regression)", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "ws-alarm-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "WS Alarm");
  const nodeId = paired.node.id as string;

  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const res = await stub.fetch(new Request("https://example.com/v1/nodes/connect", {
    headers: { Upgrade: "websocket", "X-Node-Id": nodeId },
  }));
  const client = res.webSocket!;
  client.accept();

  const nextMessage = (): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for ws message")), 3000);
      client.addEventListener("message", (ev: MessageEvent) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(ev.data)));
      }, { once: true });
    });

  client.send(JSON.stringify({
    type: MSG.NODE_HELLO,
    protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: deviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION,
      os: "darwin", arch: "arm64", capabilities: [], bridge_capabilities: [],
      tool_contract_hash: "", tools: [], ui_resources: [],
    },
  }));
  expect(((await nextMessage()) as { type: string }).type).toBe(MSG.NODE_READY);

  // Fire the safety-net alarm while the peer is fresh: it must survive.
  const check = await stub.runAlarmCheck() as { healthy: boolean; closed: number };
  expect(check.healthy).toBe(true);
  expect(check.closed).toBe(0);
  client.send(JSON.stringify({ type: MSG.NODE_HEARTBEAT }));
  const ack = (await nextMessage()) as { type: string };
  expect(ack.type).toBe(MSG.NODE_HEARTBEAT);
  expect((await control.getNode(nodeId))!.online).toBe(1);

  client.close();
});

it("bad first frame (not node.hello) is rejected", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "ws-bad-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "WS Bad");
  const nodeId = paired.node.id as string;

  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const res = await stub.fetch(new Request("https://example.com", {
    headers: { Upgrade: "websocket", "X-Node-Id": nodeId },
  }));
  const client = res.webSocket!;
  client.accept();

  client.send(JSON.stringify({ type: "tool.result", request_id: "req_x" }));
  const closeCode = await new Promise<number>((resolve) => {
    client.addEventListener("close", (ev: CloseEvent) => resolve(ev.code), { once: true });
    setTimeout(() => resolve(-1), 3000);
  });
  expect(closeCode).toBe(1008);
});
