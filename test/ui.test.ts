import { it, expect } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://example.com";
function ctx(): ExecutionContext { return {} as ExecutionContext; }
async function call(path: string): Promise<Response> {
  return worker.fetch(new Request(BASE + path), env, ctx());
}

it("GET / serves the SPA index with no-store + security headers", async () => {
  const res = await call("/");
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain('<div id="root"></div>');
  expect(html).toContain("NexusDock");
  expect(res.headers.get("Cache-Control")).toContain("no-store");
  expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
});

it("SPA client routes fall back to index", async () => {
  const res = await call("/some/client/route");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('id="root"');
});

it("static assets get immutable cache headers", async () => {
  const res = await call("/ui/assets/index--4sFosyM.js");
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toContain("immutable");
});

it("all responses carry request id + x-content-type-options", async () => {
  const res = await call("/health");
  expect(res.headers.get("X-Request-Id")).toMatch(/^req_/);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
});
