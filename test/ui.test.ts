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

it("the SPA bundle mounts the OAuth panel and keeps immutable caching", async () => {
  const html = await (await call("/")).text();
  const bundle = html.match(/src="(\/ui\/assets\/index-[^"/]+\.js)"/)?.[1];
  expect(bundle).toBeDefined();
  const res = await call(bundle!);
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toContain("immutable");
  const source = await res.text();
  expect(source).toContain('import "/ui/oauth-clients.js"');
  expect(source).toContain("`nexus-oauth-clients`");
  expect(html).toContain('href="/ui/oauth-clients.css"');
});

it("serves the OAuth panel's editable source as revalidated assets", async () => {
  const [module, stylesheet] = await Promise.all([call("/ui/oauth-clients.js"), call("/ui/oauth-clients.css")]);
  expect(module.status).toBe(200);
  expect(module.headers.get("Content-Type")).toContain("javascript");
  expect(module.headers.get("Cache-Control")).toBe("no-cache");
  expect(stylesheet.status).toBe(200);
  expect(stylesheet.headers.get("Content-Type")).toContain("text/css");
  expect(stylesheet.headers.get("Cache-Control")).toBe("no-cache");
});

it("all responses carry request id + x-content-type-options", async () => {
  const res = await call("/health");
  expect(res.headers.get("X-Request-Id")).toMatch(/^req_/);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
});
