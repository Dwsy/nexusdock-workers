/**
 * NexusDock 图标。
 *
 * 客户端拿到 MCP 服务器图标有三条通道，这里同时铺开：
 *   1. MCP 规范 `serverInfo.icons`（SEP-973）——规范通道，遵守规范的客户端读它。
 *   2. 站点自身的 favicon（`/favicon.ico`、`/favicon.svg`、`/apple-touch-icon.png`
 *      与 HTML 里的 `<link rel=icon>`）——抓 favicon 的客户端走这条，Alma 即如此。
 *   3. `data:` URI——第三方宿主页（Gemini 等 MCP 客户端）的 CSP 通常只放行它自家
 *      域名与 `data:`/`blob:`，我们自己域名上的绝对地址会被判违规：头像变裂图，
 *      对方控制台还会刷 CSP 报错。所以 `data:` URI 排在 icons 数组第一位。
 *
 * SVG 是源码，PNG/ICO 由 `scripts/build-icons.sh` 从它生成，两者保持一致。
 */

/** 图标静态路径。`public/` 是 Vite 构建产物目录，源文件在 `web/public/`。 */
export const ICON_PATH = "/icons/nexusdock.svg";
export const ICON_PNG_192_PATH = "/icons/nexusdock-192.png";
export const ICON_PNG_512_PATH = "/icons/nexusdock-512.png";

/** 站点图标路径（favicon 抓取通道）。 */
export const FAVICON_SVG_PATH = "/favicon.svg";
export const FAVICON_ICO_PATH = "/favicon.ico";
export const APPLE_TOUCH_ICON_PATH = "/apple-touch-icon.png";
export const WEB_MANIFEST_PATH = "/site.webmanifest";

/**
 * 需要由 Worker 放行的静态图标路径（精确匹配）。
 * 放在 `web/public/` 下，由 `npm run web:build` 复制进 `public/`。
 */
export const ICON_ASSET_PATHS = [
  ICON_PATH,
  ICON_PNG_192_PATH,
  ICON_PNG_512_PATH,
  FAVICON_SVG_PATH,
  FAVICON_ICO_PATH,
  APPLE_TOUCH_ICON_PATH,
  WEB_MANIFEST_PATH,
];

export interface McpIcon {
  src: string;
  mimeType: string;
  sizes?: string[];
}

/** SVG 源码 → `data:` URI。第三方宿主页的 CSP 一般放行 `data:`。 */
export function svgDataUri(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

/** isolate 内缓存一份 SVG 源码，避免每次 initialize 都去读静态资源。 */
let cachedSvg: string | null = null;

/**
 * 从静态资源里取 SVG 源码（用来生成 `data:` URI）。
 * 读不到就返回 null——调用方退回纯绝对地址，不影响握手。
 */
export async function loadIconSvg(
  env: { ASSETS?: { fetch: (request: Request) => Promise<Response> } } | undefined,
  origin: string,
): Promise<string | null> {
  if (cachedSvg !== null) return cachedSvg || null;
  const assets = env?.ASSETS;
  if (!assets) return null;
  try {
    const res = await assets.fetch(new Request(new URL(ICON_PATH, origin || "https://localhost").toString()));
    if (!res.ok) return null;
    cachedSvg = await res.text();
    return cachedSvg;
  } catch {
    return null;
  }
}

/**
 * 构造 `serverInfo.icons` 数组。
 *
 * 规范要求 `src` 是绝对 HTTPS URL 或 data URI。绝对地址优先给会丢弃 data URI 的
 * 客户端留 fallback，但绝对地址在第三方宿主页的严格 CSP 下会被挡掉（见文件头第 3
 * 条通道），所以两条都给：`data:` URI 在前（严格 CSP 的宿主能渲染），绝对地址在后。
 *
 * @param origin 站点绝对 origin（如 `https://nexusdock.example.com`）。
 * @param svgText SVG 源码；给了就额外附一条 `data:` URI。
 */
export function serverInfoIcons(origin: string, svgText?: string | null): McpIcon[] {
  const base = origin.replace(/\/+$/, "");
  const icons: McpIcon[] = [];
  if (svgText) icons.push({ src: svgDataUri(svgText), mimeType: "image/svg+xml", sizes: ["any"] });
  icons.push({ src: `${base}${ICON_PATH}`, mimeType: "image/svg+xml", sizes: ["any"] });
  icons.push({ src: `${base}${ICON_PNG_512_PATH}`, mimeType: "image/png", sizes: ["512x512"] });
  icons.push({ src: `${base}${ICON_PNG_192_PATH}`, mimeType: "image/png", sizes: ["192x192"] });
  return icons;
}
