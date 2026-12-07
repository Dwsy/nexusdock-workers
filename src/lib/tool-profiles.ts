/**
 * Nexus tool policy — the cloud-side gate for what the `/mcp` endpoint exposes.
 *
 * The model mirrors AgentDock's per-node tool profiles
 * (`agentdock/internal/app/runtime_tool_profiles.go`): an allow-list of tool
 * names plus named profiles that can be saved and re-activated.
 *
 * One deliberate difference: the tool set here is dynamic. Nexus publishes its
 * own canonical tools and every tool published by a connected node, so the
 * registry grows and shrinks as nodes connect, update or disconnect. Selected
 * names are therefore never validated against a fixed registry — a name that
 * belongs to an offline node stays in the selection and comes back with it.
 */

export const DEFAULT_TOOL_PROFILE = "default";

/** Bumped when the persisted shape changes; older payloads are rejected. */
export const TOOL_PROFILE_STATE_VERSION = 1;

export interface ToolProfileState {
  /** "default" | "" (unsaved combination) | a saved profile name. */
  active_profile: string;
  /** Enabled tool names. Empty while `active_profile` is "default". */
  selected: string[];
  /** Saved profiles, each a list of enabled tool names. */
  profiles: Record<string, string[]>;
}

export type ToolProfileAction =
  | { action: "toggle"; name: string; enabled: boolean }
  | { action: "save"; name: string; replace?: boolean }
  | { action: "activate"; name: string };

export interface ToolProfileError {
  code: string;
  message: string;
}

export type ToolProfileApplyResult =
  | { ok: true; state: ToolProfileState; changed: boolean }
  | { ok: false; error: ToolProfileError };

export function defaultToolProfileState(): ToolProfileState {
  return { active_profile: DEFAULT_TOOL_PROFILE, selected: [], profiles: {} };
}

/** Profile names are free-form but bounded, printable and never "default". */
export function validToolProfileName(name: string): boolean {
  if (!name || name !== name.trim()) return false;
  if ([...name].length > 128) return false;
  // Control characters would break the console and the persisted JSON.
  return !/[\u0000-\u001F\u007F]/.test(name);
}

/** The default profile exposes everything; every other profile is an allow-list. */
export function isToolEnabled(state: ToolProfileState, name: string): boolean {
  if (state.active_profile === DEFAULT_TOOL_PROFILE) return true;
  return state.selected.includes(name);
}

export function serializeToolProfileState(state: ToolProfileState): string {
  return JSON.stringify({
    version: TOOL_PROFILE_STATE_VERSION,
    active_profile: state.active_profile,
    selected: state.selected,
    profiles: state.profiles,
  });
}

/**
 * Parse persisted state. Returns null when the payload is unreadable or does
 * not match the current shape — callers fall back to the default policy rather
 * than serving a half-parsed allow-list.
 */
export function parseToolProfileState(raw: string | null | undefined): ToolProfileState | null {
  if (raw === null || raw === undefined || raw === "") return defaultToolProfileState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== TOOL_PROFILE_STATE_VERSION) return null;
  const active = obj.active_profile;
  if (typeof active !== "string") return null;
  const selected = normalizeNames(obj.selected);
  if (!selected) return null;
  const rawProfiles = obj.profiles;
  if (!rawProfiles || typeof rawProfiles !== "object" || Array.isArray(rawProfiles)) return null;
  const profiles: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(rawProfiles as Record<string, unknown>)) {
    if (name === DEFAULT_TOOL_PROFILE || !validToolProfileName(name)) return null;
    const list = normalizeNames(value);
    if (!list) return null;
    profiles[name] = list;
  }
  if (active === DEFAULT_TOOL_PROFILE) {
    // The default profile is the registry selection, so it carries no explicit list.
    if (selected.length !== 0) return null;
  } else if (active !== "") {
    const saved = profiles[active];
    if (!saved || !sameSelection(saved, selected)) return null;
  }
  return { active_profile: active, selected, profiles };
}

function normalizeNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry) return null;
    if (names.includes(entry)) return null;
    names.push(entry);
  }
  names.sort();
  return names;
}

function sameSelection(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Apply one configuration action.
 *
 * `knownTools` is the tool registry as it looks right now (Nexus-owned tools
 * plus every tool published by a connected node). Leaving the default profile
 * materialises it, so the resulting combination is an explicit allow-list.
 */
export function applyToolProfileAction(
  state: ToolProfileState,
  action: ToolProfileAction,
  knownTools: string[],
): ToolProfileApplyResult {
  switch (action.action) {
    case "toggle":
      return applyToggle(state, action, knownTools);
    case "save":
      return applySave(state, action, knownTools);
    case "activate":
      return applyActivate(state, action);
  }
}

function applyToggle(
  state: ToolProfileState,
  action: { name: string; enabled: boolean },
  knownTools: string[],
): ToolProfileApplyResult {
  const { name } = action;
  if (!knownTools.includes(name)) {
    return { ok: false, error: { code: "TOOL_NOT_FOUND", message: `unknown tool "${name}"` } };
  }
  if (isToolEnabled(state, name) === action.enabled) {
    return { ok: true, state, changed: false };
  }
  const base = state.active_profile === DEFAULT_TOOL_PROFILE
    ? knownTools.filter((n) => n !== name)
    : state.selected.filter((n) => n !== name);
  const selected = action.enabled ? [...new Set([...base, name])].sort() : base;
  // Editing a tool drops the saved profile: the combination becomes unsaved
  // until the admin saves it again, exactly like AgentDock's behaviour.
  return {
    ok: true,
    changed: true,
    state: { active_profile: "", selected, profiles: { ...state.profiles } },
  };
}

function applySave(
  state: ToolProfileState,
  action: { name: string; replace?: boolean },
  knownTools: string[],
): ToolProfileApplyResult {
  const { name } = action;
  if (name === DEFAULT_TOOL_PROFILE) {
    return { ok: false, error: { code: "TOOL_PROFILE_RESERVED", message: "default is a reserved profile name" } };
  }
  if (!validToolProfileName(name)) {
    return {
      ok: false,
      error: {
        code: "TOOL_PROFILE_INVALID",
        message: "profile name must contain 1 to 128 characters without control characters or surrounding whitespace",
      },
    };
  }
  if (state.profiles[name] && !action.replace) {
    return { ok: false, error: { code: "TOOL_PROFILE_EXISTS", message: "a profile with that name already exists" } };
  }
  // Saving from the default profile snapshots the registry as it looks now.
  const selected = state.active_profile === DEFAULT_TOOL_PROFILE ? [...knownTools].sort() : [...state.selected];
  return {
    ok: true,
    changed: true,
    state: {
      active_profile: name,
      selected,
      profiles: { ...state.profiles, [name]: selected },
    },
  };
}

function applyActivate(
  state: ToolProfileState,
  action: { name: string },
): ToolProfileApplyResult {
  const { name } = action;
  if (name === DEFAULT_TOOL_PROFILE) {
    const unchanged = state.active_profile === DEFAULT_TOOL_PROFILE && state.selected.length === 0;
    return {
      ok: true,
      changed: !unchanged,
      state: unchanged ? state : { active_profile: DEFAULT_TOOL_PROFILE, selected: [], profiles: { ...state.profiles } },
    };
  }
  if (!validToolProfileName(name)) {
    return { ok: false, error: { code: "TOOL_PROFILE_INVALID", message: "activate requires a valid profile name" } };
  }
  const saved = state.profiles[name];
  if (!saved) {
    return { ok: false, error: { code: "TOOL_PROFILE_NOT_FOUND", message: "tool profile does not exist" } };
  }
  const unchanged = state.active_profile === name && sameSelection(state.selected, saved);
  return {
    ok: true,
    changed: !unchanged,
    state: unchanged
      ? state
      : { active_profile: name, selected: [...saved], profiles: { ...state.profiles } },
  };
}
