import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

describe("P0 health & readiness", () => {
  it("GET /health returns liveness without touching dependencies", async () => {
    const res = await worker.fetch(new Request("https://example.com/health"), env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "nexusdock" });
  });

  it("GET /healthz alias works", async () => {
    const res = await worker.fetch(new Request("https://example.com/healthz"), env, {} as ExecutionContext);
    expect(res.status).toBe(200);
  });

  it("GET /ready builds schema and reports ok", async () => {
    const res = await worker.fetch(new Request("https://example.com/ready"), env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; service: string };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("nexusdock");
  });

  it("GET /v1/system/status is admin-protected", async () => {
    const res = await worker.fetch(
      new Request("https://example.com/v1/system/status"),
      env,
      {} as ExecutionContext,
    );
    expect(res.status).toBe(401);
  });

  it("all DO bindings are wired (probes)", async () => {
    for (const p of ["control", "node", "recall"]) {
      const res = await worker.fetch(
        new Request(`https://example.com/__probe/${p}`),
        env,
        {} as ExecutionContext,
      );
      expect(res.status).toBe(200);
    }
  });

  it("unknown /v1 route returns structured 404", async () => {
    const res = await worker.fetch(
      new Request("https://example.com/v1/does-not-exist"),
      env,
      {} as ExecutionContext,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("NOT_FOUND");
  });
});
