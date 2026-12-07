import { describe, it, expect } from "vitest";
import { buildForwardHeaders, isForwardableHeader } from "../src/lib/forward-headers";

/**
 * D23：客户端请求头整份透传，只拦凭证头。
 * 这些用例锁住「放行边界」——白名单时代靠 D18 文档约束，改坏了 CI 不会红。
 */

function headersOf(init: Record<string, string>): Headers {
  return new Headers(init);
}

describe("forward headers", () => {
  it("forwards the whole client header set except credentials", () => {
    const source = headersOf({
      accept: "*/*",
      "accept-encoding": "gzip, deflate, br",
      "accept-language": "zh-CN,zh;q=0.9",
      "content-type": "text/plain; charset=utf-8",
      host: "nexusdock.example.com",
      origin: "https://example.com",
      referer: "https://example.com/page?q=1",
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      "content-length": "128",
      "cf-connecting-ip": "203.0.113.7",
      "cf-ray": "8abc-def",
      "sec-fetch-site": "same-origin",
      "x-request-id": "req-1",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    const forwarded = buildForwardHeaders(source);

    expect(forwarded["accept"]).toBe("*/*");
    expect(forwarded["accept-encoding"]).toBe("gzip, deflate, br");
    expect(forwarded["host"]).toBe("nexusdock.example.com");
    expect(forwarded["origin"]).toBe("https://example.com");
    expect(forwarded["referer"]).toBe("https://example.com/page?q=1");
    expect(forwarded["content-length"]).toBe("128");
    expect(forwarded["cf-connecting-ip"]).toBe("203.0.113.7");
    expect(forwarded["cf-ray"]).toBe("8abc-def");
    expect(forwarded["sec-fetch-site"]).toBe("same-origin");
    expect(forwarded["x-request-id"]).toBe("req-1");
    expect(forwarded["traceparent"]).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
    // 客户端原样声明的 content-type 不再被改写成 application/json：
    // headers 描述的是「原始客户端发了什么」，不是 WS 信封里的 body 类型。
    expect(forwarded["content-type"]).toBe("text/plain; charset=utf-8");
  });

  it("drops credentials that would let a node call Nexus back as the user", () => {
    const source = headersOf({
      authorization: "Bearer mcp-token",
      cookie: "nexus_session=abc",
      "proxy-authorization": "Basic zzz",
      "x-csrf-token": "csrf-value",
      "x-forwarded-for": "198.51.100.9",
      "user-agent": "curl/8.0",
    });
    const forwarded = buildForwardHeaders(source);

    expect(forwarded["authorization"]).toBeUndefined();
    expect(forwarded["cookie"]).toBeUndefined();
    expect(forwarded["proxy-authorization"]).toBeUndefined();
    expect(forwarded["x-csrf-token"]).toBeUndefined();
    // 非凭证头照常放行，包括看起来像客户端伪造的 x-forwarded-for。
    expect(forwarded["x-forwarded-for"]).toBe("198.51.100.9");
    expect(forwarded["user-agent"]).toBe("curl/8.0");
  });

  it("blocks credential names case-insensitively", () => {
    expect(isForwardableHeader("Authorization")).toBe(false);
    expect(isForwardableHeader("COOKIE")).toBe(false);
    expect(isForwardableHeader("X-CSRF-Token")).toBe(false);
    expect(isForwardableHeader("X-Custom")).toBe(true);
    expect(isForwardableHeader("Host")).toBe(true);
  });

  it("lowercases keys and omits empty values", () => {
    const source = headersOf({
      "X-Request-Id": "req-2",
      "X-Empty": "   ",
      "User-Agent": "  curl/8.0  ",
    });
    const forwarded = buildForwardHeaders(source);

    expect(forwarded["x-request-id"]).toBe("req-2");
    expect("x-empty" in forwarded).toBe(false);
    expect(forwarded["user-agent"]).toBe("curl/8.0");
  });
});