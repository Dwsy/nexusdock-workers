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
let cookie = "";
let csrf = "";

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
function writeHeaders(): Record<string, string> {
  return { Cookie: cookie, "X-CSRF-Token": csrf, Origin: BASE, "Content-Type": "application/json" };
}

it("recall write/read/search with field-weighted scoring", async () => {
  const path = "recall/docs/projects/demo/project.md";
  const content = "---\ntitle: Demo Project\nscope: project\nstatus: active\n---\nThe kubernetes deployment uses Redis for caching.\n";
  const w = await call("/v1/recall", { method: "POST", headers: writeHeaders(), body: JSON.stringify({ path, content, overwrite: true, confirmed: true }) });
  expect(w.status).toBe(200);

  const r = await call("/v1/recall/" + encodeURIComponent(path), { headers: { Cookie: cookie } });
  expect(r.status).toBe(200);
  const entry = await r.json() as any;
  expect(entry.recall.frontmatter.title).toBe("Demo Project");
  expect(entry.recall.content).toContain("kubernetes");
  expect(entry.recall.type).toBe("file");
  expect(entry.recall.name).toBe("project.md");

  const s = await call("/v1/recall/search", { method: "POST", headers: writeHeaders(), body: JSON.stringify({ query: "kubernetes redis" }) });
  const results = (await s.json() as any).results as { path: string; score: number }[];
  expect(results.some((x) => x.path === path && x.score > 0)).toBe(true);

  // The UI list contract: every row is a typed file with a display name.
  const list = await call("/v1/recall?max_entries=500", { headers: { Cookie: cookie } });
  const entries = (await list.json() as any).entries as { path: string; name: string; type: string }[];
  const row = entries.find((e) => e.path === path);
  expect(row).toBeTruthy();
  expect(row!.type).toBe("file");
  expect(row!.name).toBe("project.md");
});

it("rejects disallowed path and private-notes via recall_read", async () => {
  const bad = await call("/v1/recall", { method: "POST", headers: writeHeaders(), body: JSON.stringify({ path: "../../etc/passwd", content: "x", confirmed: true }) });
  expect(bad.status).toBe(400);
  const priv = await call("/v1/recall/" + encodeURIComponent("private-notes/notes/secret.md"), { headers: { Cookie: cookie } });
  expect(priv.status).toBe(400);
});

it("workflow publish/list/match/retire + immutable version", async () => {
  const tpl = {
    id: "deploy-flow", version: "1.0.0", title: "Deploy flow",
    match: { keywords: ["kubernetes", "deploy"], type: "deployment", devices: ["mac"] },
    completion_conditions: ["service healthy"],
    steps: [{ id: "s1", title: "build", phase: "execute" }],
  };
  const pub = await call("/v1/workflow-templates/publish", { method: "POST", headers: writeHeaders(), body: JSON.stringify(tpl) });
  expect(pub.status).toBe(200);
  const published = await pub.json() as any;
  expect(published.hash).toMatch(/^sha256:/);

  // Immutable version
  const dup = await call("/v1/workflow-templates/publish", { method: "POST", headers: writeHeaders(), body: JSON.stringify(tpl) });
  expect(dup.status).toBe(409);

  const list = await call("/v1/workflow-templates", { headers: { Cookie: cookie } });
  expect((await list.json() as any).templates.some((t: any) => t.id === "deploy-flow" && t.status === "active")).toBe(true);

  const match = await call("/v1/workflow-templates/match", { method: "POST", headers: writeHeaders(), body: JSON.stringify({ goal: "deploy to kubernetes on mac" }) });
  const candidates = (await match.json() as any).candidates as { id: string; score: number }[];
  expect(candidates.find((c) => c.id === "deploy-flow")!.score).toBeGreaterThan(0);

  const retire = await call("/v1/workflow-templates/deploy-flow/1.0.0/retire", { method: "POST", headers: writeHeaders() });
  expect(retire.status).toBe(200);
});

it("private notes: metadata search never leaks body", async () => {
  const w = await call("/v1/private-notes/write", {
    method: "POST", headers: writeHeaders(),
    body: JSON.stringify({ path: "secret.md", content: "---\ntitle: API Keys\nsummary: prod credentials\ntags: secret\n---\nSUPER_SECRET_BODY_12345", confirmed: true }),
  });
  expect(w.status).toBe(200);
  const s = await call("/v1/private-notes/search", { method: "POST", headers: writeHeaders(), body: JSON.stringify({ query: "API" }) });
  const body = await s.text();
  expect(body).toContain("API Keys");
  expect(body).not.toContain("SUPER_SECRET_BODY_12345");
});

it("context index respects budgets", async () => {
  const r = await call("/v1/recall/context-index", { method: "POST", headers: writeHeaders(), body: "{}" });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(typeof body.index).toBe("string");
  expect(body.bytes).toBeLessThanOrEqual(3000);
});

it("recall tools require admin/device auth", async () => {
  const r = await call("/v1/recall");
  expect(r.status).toBe(401);
});
