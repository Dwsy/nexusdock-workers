const grantsPath = "/v1/settings/mcp/oauth-grants";

const translations = {
  en: {
    title: "OAuth clients", refresh: "Refresh", loading: "Loading…", empty: "No OAuth clients yet.",
    unnamed: "Unnamed OAuth client", active: "Active", expired: "Expired", revoked: "Revoked",
    created: "Authorized", seen: "Last MCP request", endpoint: "Endpoint", unknown: "—",
    noAgent: "No User-Agent recorded", mcpAgent: "MCP request", tokenAgent: "Token request",
    edit: "Edit label", label: "Label", save: "Save", cancel: "Cancel", revoke: "Revoke",
    confirm: (name) => `Revoke access for “${name}”? It will need to authorize again.`,
    saved: "Label saved.", disconnected: "Access revoked.",
    loadError: "Could not load OAuth clients. Try refreshing.",
    saveError: "Could not save the label.", revokeError: "Could not revoke access.",
  },
  "zh-CN": {
    title: "OAuth 客户端", refresh: "刷新", loading: "加载中…", empty: "暂无 OAuth 授权。",
    unnamed: "未命名的 OAuth 客户端", active: "有效", expired: "已过期", revoked: "已撤销",
    created: "授权时间", seen: "最近 MCP 请求", endpoint: "接入端点", unknown: "—",
    noAgent: "暂无 User-Agent 记录", mcpAgent: "MCP 请求", tokenAgent: "令牌请求",
    edit: "编辑备注", label: "备注", save: "保存", cancel: "取消", revoke: "撤销授权",
    confirm: (name) => `撤销「${name}」的访问权限？客户端需要重新授权才能连接。`,
    saved: "备注已保存。", disconnected: "授权已撤销。",
    loadError: "加载 OAuth 客户端失败，请刷新重试。",
    saveError: "未能保存备注。", revokeError: "未能撤销授权。",
  },
};

function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}

function button(label, className = "is-secondary", type = "button") {
  return element("button", { class: `nx-button is-small ${className}`, type }, label);
}

// Platform names are hints from the reported header, including when a relay sends it.
function platformOf(userAgent) {
  if (/\b(?:iPhone|iPad|iPod|iOS)\b/i.test(userAgent)) return "iOS";
  if (/\b(?:Macintosh|Mac OS X|macOS|Darwin)\b/i.test(userAgent)) return "macOS";
  if (/\bAndroid\b/i.test(userAgent)) return "Android";
  if (/\b(?:Windows|win32)\b/i.test(userAgent)) return "Windows";
  if (/\bLinux\b/i.test(userAgent)) return "Linux";
  return "";
}

async function requestJson(path, options) {
  const response = await fetch(path, { cache: "no-store", ...options });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

class NexusOAuthClients extends HTMLElement {
  static observedAttributes = ["lang"];

  #connection;
  #items = [];
  #loading = false;
  #loadError = false;
  #pending = false;
  #refresh;
  #notice;

  get #locale() {
    return (this.lang || document.documentElement.lang).startsWith("zh") ? "zh-CN" : "en";
  }

  connectedCallback() {
    this.#connection = new AbortController();
    this.#loading = false;
    this.#pending = false;
    void this.#load();
  }

  disconnectedCallback() {
    this.#connection?.abort();
  }

  attributeChangedCallback() {
    if (this.isConnected && this.#connection) this.#render();
  }

  async #load(restoreFocus = false) {
    const { signal } = this.#connection;
    if (this.#loading || this.#pending) return;
    this.#loading = true;
    this.#loadError = false;
    this.#render();
    try {
      const result = await requestJson(grantsPath, { signal });
      if (!signal.aborted) this.#items = result.items;
    } catch {
      if (!signal.aborted) this.#loadError = true;
    } finally {
      if (!signal.aborted) {
        this.#loading = false;
        this.#render();
        if (restoreFocus) this.#refresh.focus();
      }
    }
  }

  #render() {
    const t = translations[this.#locale];
    this.#refresh = button(t.refresh);
    this.#refresh.disabled = this.#loading || this.#pending;
    this.#refresh.addEventListener("click", () => void this.#load(true));
    this.#notice = element("p", { class: "oauth-client-notice", role: "status" });
    const body = element("div", { class: "mcp-access-body" }, this.#notice);
    if (this.#loading) {
      this.#notice.textContent = t.loading;
    } else if (this.#loadError) {
      this.#report(t.loadError, true);
    } else if (this.#items.length === 0) {
      this.#notice.textContent = t.empty;
    } else {
      body.append(element("ul", { class: "oauth-client-list" }, ...this.#items.map((grant) => this.#grant(grant, t))));
    }
    this.replaceChildren(element("section", { class: "mcp-access-card oauth-clients" },
      element("header", {}, element("h3", {}, t.title), this.#refresh), body,
    ));
  }

  #grant(grant, t) {
    const name = grant.label || grant.client_name || t.unnamed;
    const platform = platformOf(grant.user_agent);
    const subtitle = [grant.label ? grant.client_name : "", platform].filter(Boolean).join(" · ");
    const row = element("li", { class: "oauth-client", "data-grant-id": grant.id },
      element("div", { class: "oauth-client-heading" }, element("h4", {}, name),
        element("span", { class: "oauth-client-status", "data-status": grant.status }, t[grant.status]),
      ),
    );
    if (subtitle) row.append(element("p", { class: "oauth-client-muted" }, subtitle));

    const dates = element("dl", { class: "oauth-client-dates" },
      this.#field(t.created, this.#time(grant.created_at, t.unknown)),
      this.#field(t.seen, this.#time(grant.last_seen_at, t.unknown)),
    );
    if (grant.resource) {
      const endpoint = URL.canParse(grant.resource) ? new URL(grant.resource).pathname : grant.resource;
      dates.append(this.#field(t.endpoint, element("code", {}, endpoint)));
    }
    row.append(dates);

    if (grant.user_agent) {
      const source = grant.user_agent_source === "mcp" ? t.mcpAgent : t.tokenAgent;
      row.append(element("details", { class: "oauth-client-agent" },
        element("summary", {}, `User-Agent · ${source}`),
        element("code", {}, grant.user_agent),
      ));
    } else {
      row.append(element("p", { class: "oauth-client-muted" }, t.noAgent));
    }

    const edit = button(t.edit);
    const actions = element("div", { class: "oauth-client-actions" }, edit);
    if (grant.status === "active") {
      const revoke = button(t.revoke, "is-danger");
      revoke.addEventListener("click", () => {
        if (this.#pending || !window.confirm(t.confirm(name))) return;
        void this.#mutate(grant, "DELETE", undefined, row);
      });
      actions.append(revoke);
    }

    const input = element("input", { type: "text", maxlength: "80", autocomplete: "off" });
    input.value = grant.label;
    const cancel = button(t.cancel);
    const save = button(t.save, "is-primary", "submit");
    const form = element("form", { class: "oauth-client-editor", hidden: "" },
      element("label", { class: "mcp-access-field" }, element("span", {}, t.label), input),
      element("div", { class: "oauth-client-actions" }, save, cancel),
    );
    edit.addEventListener("click", () => {
      actions.hidden = true;
      form.hidden = false;
      input.focus();
    });
    cancel.addEventListener("click", () => {
      input.value = grant.label;
      form.hidden = true;
      actions.hidden = false;
      edit.focus();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#mutate(grant, "PATCH", input.value.trim(), row);
    });
    row.append(actions, form);
    return row;
  }

  #field(label, value) {
    return element("div", {}, element("dt", {}, label), element("dd", {}, value));
  }

  #time(value, fallback) {
    if (!value) return fallback;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return fallback;
    const text = date.toLocaleString(this.#locale, { dateStyle: "medium", timeStyle: "short" });
    return element("time", { datetime: value }, text);
  }

  #report(text, error = false) {
    this.#notice.setAttribute("role", error ? "alert" : "status");
    this.#notice.classList.toggle("is-error", error);
    this.#notice.textContent = text;
  }

  async #mutate(grant, method, label, row) {
    if (this.#pending) return;
    const t = translations[this.#locale];
    const { signal } = this.#connection;
    const controls = row.querySelectorAll("input, button");
    this.#pending = true;
    this.#refresh.disabled = true;
    for (const control of controls) control.disabled = true;
    this.#report("");
    try {
      const { csrf_token: csrf } = await requestJson("/v1/auth/csrf", { signal });
      const headers = { "X-CSRF-Token": csrf };
      const options = { method, signal, headers };
      if (method === "PATCH") {
        headers["Content-Type"] = "application/json";
        options.body = JSON.stringify({ label });
      }
      await requestJson(`${grantsPath}/${encodeURIComponent(grant.id)}`, options);
      if (signal.aborted) return;
      this.#items = this.#items.map((item) => item.id !== grant.id ? item : (method === "PATCH"
        ? { ...item, label }
        : { ...item, status: "revoked" }));
      if (method === "DELETE") {
        this.#items.sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
      }
      this.#render();
      this.#report(method === "PATCH" ? t.saved : t.disconnected);
      this.querySelector(`[data-grant-id="${CSS.escape(grant.id)}"] button`)?.focus();
    } catch {
      if (!signal.aborted) this.#report(method === "PATCH" ? t.saveError : t.revokeError, true);
    } finally {
      if (!signal.aborted) {
        this.#pending = false;
        this.#refresh.disabled = false;
        for (const control of controls) control.disabled = false;
      }
    }
  }
}

customElements.define("nexus-oauth-clients", NexusOAuthClients);
