/**
 * MCP App resources (agentdock-protocol `protocol.go` + NexusDock
 * `internal/httpx/mcp_resources.go`).
 *
 * The upstream Go edition embeds an 88 KB `mcpapps/app.html` renderer. The
 * Workers edition ships a compact renderer instead: it implements the same MCP
 * Apps handshake (`ui/initialize` → `ui/notifications/initialized`,
 * `ui/notifications/tool-result`, host theming, teardown) and renders the
 * structured tool result as readable sections. Contracts and URIs are identical,
 * so a host that binds by URI/contract keeps working; only the visual density
 * differs.
 */

import { UI_URI } from "./mcp-contract";

/** Nexus-owned MCP Apps, always publishable when the apps toggle is on. */
export const NEXUS_OWNED_APPS = [
  { uri: UI_URI.CONTEXT, view: "agentdock_context", title: "NexusDock context", description: "NexusDock fleet context and shared capability view." },
  { uri: UI_URI.RECALL, view: "recall", title: "NexusDock Recall", description: "NexusDock Recall write result view." },
  { uri: UI_URI.WORKFLOW, view: "workflow", title: "NexusDock workflow", description: "NexusDock workflow template match view." },
] as const;

export function nexusOwnedApp(uri: string): (typeof NEXUS_OWNED_APPS)[number] | undefined {
  return NEXUS_OWNED_APPS.find((app) => app.uri === uri);
}

/** Stable resource name derived from the URI, e.g. `agentdock-recall`. */
export function mcpAppResourceName(uri: string): string {
  const name = uri.replace(/^ui:\/\/agentdock\//, "").replace(/\//g, "-").replace(/^-+|-+$/g, "");
  return name ? "agentdock-" + name : "agentdock-mcp-app";
}

/**
 * Resource `_meta.ui`. Workers has no public asset domain for these documents,
 * so `domain` is only set when PUBLIC_URL is configured.
 */
export function resourceMeta(publicUrl: string): Record<string, unknown> {
  const ui: Record<string, unknown> = {
    csp: { connectDomains: [] as string[], resourceDomains: [] as string[] },
    prefersBorder: true,
  };
  const domain = publicUrl.trim().replace(/\/+$/, "");
  if (domain) ui.domain = domain;
  return { ui };
}

/** Rendered MCP App document for one known view. */
export function renderApp(view: string, title: string): string {
  // eslint-disable-next-line no-useless-escape
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'">
<title>${escapeHTML(title)}</title>
<style>
:root{color-scheme:light dark;font:13px/1.5 ui-sans-serif,-apple-system,"Segoe UI",sans-serif;--fg:#111;--fg-2:#555;--muted:#8a8a8a;--bg:#fff;--border:#e6e6e6;--chip:#f2f2f2;--ok:#52745e;--warn:#8a6d55;--bad:#8a5a55}
:root[data-theme="dark"]{color-scheme:dark;--fg:#f2f2f2;--fg-2:#b7b7b7;--muted:#8d8d8d;--bg:#1b1b1b;--border:#343434;--chip:#2b2b2b;--ok:#8fc19a;--warn:#d1b08a;--bad:#d59a94}
@media(prefers-color-scheme:dark){:root:not([data-theme]){color-scheme:dark;--fg:#f2f2f2;--fg-2:#b7b7b7;--muted:#8d8d8d;--bg:#1b1b1b;--border:#343434;--chip:#2b2b2b;--ok:#8fc19a;--warn:#d1b08a;--bad:#d59a94}}
*{box-sizing:border-box}body{margin:0;background:transparent;color:var(--fg);font:inherit}
main{padding:12px 14px}.waiting{color:var(--muted)}
h2{margin:0 0 2px;font-size:13px;font-weight:700}
.sub{margin:0 0 10px;color:var(--muted);font-size:10px;letter-spacing:.06em;text-transform:uppercase}
section{border-top:1px solid var(--border);padding:10px 0 2px}
section:first-of-type{border-top:0}
h3{margin:0 0 6px;font-size:11.5px;font-weight:700}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 12px;padding:5px 0;border-bottom:1px solid var(--border)}
.row:last-child{border-bottom:0}
.name{min-width:0;font-size:11.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.desc{grid-column:1/-1;color:var(--muted);font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.side{display:flex;gap:6px;align-items:center;color:var(--fg-2);font-size:10px;white-space:nowrap}
.dot{width:6px;height:6px;border-radius:50%;background:var(--muted);flex:0 0 auto}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}.dot.warn{background:var(--warn)}
.chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px}
.chip{padding:1px 6px;border-radius:999px;background:var(--chip);color:var(--fg-2);font-size:10px}
.empty{color:var(--muted);font-size:11px;padding:4px 0}
pre{margin:6px 0 0;padding:8px 0 0;border-top:1px solid var(--border);max-height:420px;overflow:auto;white-space:pre-wrap;word-break:break-word;font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
</style></head>
<body><main><div id="content" class="waiting">Waiting for tool output…</div></main>
<script>
(() => {
  "use strict";
  const EXPECTED_VIEW = ${JSON.stringify(view)};
  const root = document.getElementById("content");
  let rpcID = 0;
  let pendingRPC = new Map();
  const notify = (method, params) => window.parent.postMessage({ jsonrpc: "2.0", method, params: params || {} }, "*");
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++rpcID;
    pendingRPC.set(id, { resolve, reject });
    window.parent.postMessage({ jsonrpc: "2.0", id, method, params: params || {} }, "*");
  });

  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const isObj = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const dotClass = (item) => item.online === true ? "ok" : item.online === false ? "bad" : "";

  function row(name, side, desc) {
    return '<div class="row"><span class="name">' + esc(name) + "</span><span class=\"side\">" + (side || "") + "</span>"
      + (desc ? '<span class="desc">' + esc(desc) + "</span>" : "") + "</div>";
  }

  function section(title, body) {
    return "<section><h3>" + esc(title) + "</h3>" + body + "</section>";
  }

  function listSection(title, items, describe) {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return section(title, '<div class="empty">None</div>');
    return section(title, list.slice(0, 60).map((item) => {
      const label = item && (item.name || item.path || item.title || item.id || item.template_id) || "—";
      const side = item && item.online === true ? '<span class="dot ok"></span>online'
        : item && item.online === false ? '<span class="dot bad"></span>offline'
        : item && item.score != null ? esc(item.score) : "";
      return row(label, side, describe(item));
    }).join(""));
  }

  function chips(values) {
    if (!Array.isArray(values) || values.length === 0) return "";
    return '<div class="chips">' + values.slice(0, 24).map((v) => '<span class="chip">' + esc(v) + "</span>").join("") + "</div>";
  }

  function renderFleet(data) {
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const shared = isObj(data.shared) ? data.shared : {};
    let html = "<h2>Fleet context</h2><p class=\"sub\">" + nodes.length + " node(s)</p>";
    html += section("Nodes", nodes.length === 0
      ? '<div class="empty">No enabled nodes</div>'
      : nodes.map((node) => {
          const side = node.online === true ? '<span class="dot ok"></span>online' : '<span class="dot bad"></span>offline';
          const detail = node.error ? node.error : (node.version || "") + (node.os ? " · " + node.os + "/" + (node.arch || "?") : "");
          return row(node.name || node.node_id, side, detail) + chips(node.capabilities);
        }).join(""));
    html += listSection("Shared workflow templates", shared.workflow_templates, (item) => item && item.description);
    html += listSection("Shared recall index", shared.recall && shared.recall.items, (item) => item && item.description);
    html += listSection("Shared rules", shared.rules, null);
    return html;
  }

  function renderRecall(data) {
    let html = "<h2>Recall</h2><p class=\"sub\">" + esc(data.recall_action || data.action || "result") + "</p>";
    if (data.path || data.recall_target) html += row(data.path || "", esc(data.recall_target || ""));
    if (Array.isArray(data.warnings) && data.warnings.length) html += section("Warnings", data.warnings.map((w) => '<div class="empty">' + esc(w) + "</div>").join(""));
    if (data.diff) html += section("Diff", "<pre>" + esc(data.diff) + "</pre>");
    if (data.recall && data.recall.frontmatter) html += section("Frontmatter", "<pre>" + esc(JSON.stringify(data.recall.frontmatter, null, 2)) + "</pre>");
    if (!data.path && !data.diff && !data.warnings) html += section("Result", "<pre>" + esc(JSON.stringify(data, null, 2)) + "</pre>");
    return html;
  }

  function renderWorkflow(data) {
    let html = "<h2>Workflow templates</h2><p class=\"sub\">" + esc(data.action || "result") + "</p>";
    if (data.recommended) html += row(data.recommended, "", data.recommendation_reason || "");
    html += listSection("Candidates", data.candidates, (item) => item && item.reason);
    html += listSection("Templates", data.templates, (item) => item && (item.title || item.description));
    if (data.next_required_action) html += section("Next step", '<div class="empty">' + esc(data.next_required_action) + "</div>");
    if (!data.candidates && !data.templates) html += section("Result", "<pre>" + esc(JSON.stringify(data, null, 2)) + "</pre>");
    return html;
  }

  function render(data) {
    if (!isObj(data)) { root.className = "waiting"; return; }
    root.className = "";
    if (EXPECTED_VIEW === "agentdock_context") root.innerHTML = renderFleet(data);
    else if (EXPECTED_VIEW === "recall") root.innerHTML = renderRecall(data);
    else if (EXPECTED_VIEW === "workflow") root.innerHTML = renderWorkflow(data);
    else root.innerHTML = section("Result", "<pre>" + esc(JSON.stringify(data, null, 2)) + "</pre>");
  }

  function applyHostContext(context) {
    if (!isObj(context)) return;
    const theme = context.theme || (context.hostContext && context.hostContext.theme);
    if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!isObj(message) || message.jsonrpc !== "2.0") return;
    if (message.id !== undefined && !message.method) {
      const pending = pendingRPC.get(message.id);
      if (!pending) return;
      pendingRPC.delete(message.id);
      if (message.error) pending.reject(message.error); else pending.resolve(message.result);
      return;
    }
    if (message.method === "ui/notifications/host-context-changed") { applyHostContext(message.params); return; }
    if (message.method === "ui/notifications/tool-result") {
      const params = message.params || {};
      render(params.structuredContent || params);
    }
  }, { passive: true });

  request("ui/initialize", {}).then((result) => {
    applyHostContext(result && result.hostContext);
    notify("ui/notifications/initialized", {});
  }).catch(() => { notify("ui/notifications/initialized", {}); });
})();
</script></body></html>`;
}

function escapeHTML(value: string): string {
  return value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
}
