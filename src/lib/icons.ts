/**
 * NexusDock 图标。
 *
 * 客户端拿到 MCP 服务器图标有两条通道，这里同时铺开：
 *   1. MCP 规范 `serverInfo.icons`（SEP-973）——规范通道，遵守规范的客户端读它。
 *   2. 站点自身的 favicon（`/favicon.ico`、`/favicon.svg`、`/apple-touch-icon.png`
 *      与 HTML 里的 `<link rel=icon>`）——抓 favicon 的客户端走这条，Alma 即如此。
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

/**
 * 构造 `serverInfo.icons` 数组。
 *
 * 规范要求 `src` 是绝对 HTTPS URL 或 data URI。这里用绝对地址而不是 data URI：
 * data URI 在部分客户端里会被丢弃，而且每次 initialize 都要重复传输一遍。
 *
 * @param origin 站点绝对 origin（如 `https://nexusdock.example.com`）。
 */
export function serverInfoIcons(origin: string): McpIcon[] {
  const base = origin.replace(/\/+$/, "");
  return [
    { src: `${base}${ICON_PATH}`, mimeType: "image/svg+xml", sizes: ["any"] },
    { src: `${base}${ICON_PNG_512_PATH}`, mimeType: "image/png", sizes: ["512x512"] },
    { src: `${base}${ICON_PNG_192_PATH}`, mimeType: "image/png", sizes: ["192x192"] },
  ];
}
