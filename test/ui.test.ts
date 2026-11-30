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

it("the SPA bundle uses immutable caching and includes React OAuth grants without legacy Web Component", async () => {
  const html = await (await call("/")).text();
  expect(html).not.toContain("/ui/oauth-clients.css");
  expect(html).not.toContain("/ui/oauth-clients.js");

  const bundle = html.match(/src="(\/ui\/assets\/index-[^"/]+\.js)"/)?.[1];
  expect(bundle).toBeDefined();
  const res = await call(bundle!);
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toContain("immutable");
  const source = await res.text();
  expect(source).toContain("/v1/settings/mcp/oauth-grants");
  expect(source).toContain("oauth-grants-panel");
  expect(source).not.toContain('import "/ui/oauth-clients.js"');
  expect(source).not.toContain("nexus-oauth-clients");
});

it("CSP self-check: index.html has no external script, stylesheet, or font URLs", async () => {
  const html = await (await call("/")).text();
  expect(html).not.toMatch(/<(?:script|link)[^>]+(?:src|href)="https?:\/\//i);
  const cssPath = html.match(/href="(\/ui\/assets\/[^"/]+\.css)"/)?.[1];
  expect(cssPath).toBeDefined();
  const cssRes = await call(cssPath!);
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers.get("Cache-Control")).toContain("immutable");
  const css = await cssRes.text();
  expect(css).not.toMatch(/@import\s+url\(["']?https?:\/\//i);
});

it("all responses carry request id + x-content-type-options", async () => {
  const res = await call("/health");
  expect(res.headers.get("X-Request-Id")).toMatch(/^req_/);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
});
