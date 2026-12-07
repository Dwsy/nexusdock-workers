import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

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
async function rpc(method: string, headers: Record<string, string> = {}): Promise<any> {
  const res = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
  });
  return { status: res.status, body: await res.json() as any };
}

let mcpToken = "";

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
  const cookie = cookieFrom(login);
  mcpToken = ((await (await call("/v1/settings/mcp-token", { headers: { Cookie: cookie } })).json()) as { token: string }).token;
});

it("initialize advertises serverInfo.icons with absolute https URLs", async () => {
  const res = await rpc("initialize", { Authorization: `Bearer ${mcpToken}` });
  expect(res.status).toBe(200);
  const info = res.body.result.serverInfo;
  expect(info.name).toBe("nexusdock");
  expect(Array.isArray(info.icons)).toBe(true);
  expect(info.icons.length).toBeGreaterThan(0);
  for (const icon of info.icons) {
    // 规范要求 src 是绝对 URI；data URI 允许，但本实现用绝对 https 地址。
    expect(icon.src).toMatch(/^https?:\/\//);
    expect(icon.src.startsWith(BASE)).toBe(true);
    expect(typeof icon.mimeType).toBe("string");
  }
  expect(info.icons.some((i: { mimeType: string }) => i.mimeType === "image/svg+xml")).toBe(true);
  expect(info.icons.some((i: { mimeType: string }) => i.mimeType === "image/png")).toBe(true);
});

it("every advertised icon URL is fetchable and returns an image", async () => {
  const res = await rpc("initialize", { Authorization: `Bearer ${mcpToken}` });
  for (const icon of res.body.result.serverInfo.icons as { src: string }[]) {
    // icon.src 已是绝对地址，直接请求，不再拼 BASE。
    const asset = await worker.fetch(new Request(icon.src), env, ctx());
    expect(asset.status, icon.src).toBe(200);
    expect(asset.headers.get("Content-Type"), icon.src).toMatch(/^image\//);
    expect((await asset.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }
});

it("static icon assets are served: favicon.ico, favicon.svg, icons, manifest", async () => {
  for (const path of [
    "/favicon.ico",
    "/favicon.svg",
    "/icons/nexusdock.svg",
    "/icons/nexusdock-192.png",
    "/icons/nexusdock-512.png",
    "/apple-touch-icon.png",
    "/site.webmanifest",
  ]) {
    const res = await call(path);
    expect(res.status, path).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }
});

it("SPA index links real icon files instead of an inline data URI", async () => {
  const html = await (await call("/")).text();
  expect(html).toContain('href="/favicon.svg"');
  expect(html).toContain('href="/apple-touch-icon.png"');
  expect(html).toContain('href="/site.webmanifest"');
  expect(html).not.toContain('href="data:image/svg+xml');
});

it("OAuth metadata exposes logo_uri pointing at the icon", async () => {
  for (const path of [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const res = await call(path);
    expect(res.status).toBe(200);
    const body = await res.json() as { logo_uri?: string };
    expect(body.logo_uri, path).toBe(`${BASE}/icons/nexusdock.svg`);
  }
});
