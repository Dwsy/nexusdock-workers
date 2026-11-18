/**
 * Model-facing Markdown edit primitives for Recall writes.
 * Ported from `internal/recall/edit.go` so the Workers edition produces the
 * same patch ordering, section semantics and compact one-hunk diff shape.
 * Pure functions only — RecallDO owns storage.
 */

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

function ensureTrailingNewline(value: string): string {
  if (value === "" || value.endsWith("\n")) return value;
  return value + "\n";
}

function splitLines(value: string): string[] {
  return value.split("\n");
}

/**
 * Apply recall patch operations in AgentDock order: literal replacement,
 * section replacement, then append. Returns the new content and change count.
 */
export function applyMarkdownPatch(
  content: string,
  old: string,
  replacement: string,
  section: string,
  sectionContent: string,
  appendText: string,
): { content: string; changes: number } {
  let current = content;
  let changes = 0;
  let operations = 0;

  if (old !== "") {
    operations++;
    const count = current.split(old).length - 1;
    if (count === 0) throw new Error("patch old text was not found");
    current = current.split(old).join(replacement);
    changes += count;
  }
  if (section.trim() !== "") {
    operations++;
    current = replaceMarkdownSection(current, section, sectionContent);
    changes++;
  }
  if (appendText !== "") {
    operations++;
    current = ensureTrailingNewline(current) + appendText;
    changes++;
  }
  if (operations === 0) throw new Error("provide old/new, section/section_content, or append");
  return { content: current, changes };
}

/** Replace the body of one heading's section, ending at the next heading of equal or higher level. */
export function replaceMarkdownSection(content: string, heading: string, sectionContent: string): string {
  const wanted = heading.trim();
  const lines = splitLines(content);
  let start = -1;
  let end = lines.length;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const match = HEADING_RE.exec(lines[i]);
    if (match && match[2].trim() === wanted) {
      start = i;
      level = match[1].length;
      break;
    }
  }
  if (start < 0) throw new Error(`section heading was not found: ${wanted}`);
  for (let i = start + 1; i < lines.length; i++) {
    const match = HEADING_RE.exec(lines[i]);
    if (match && match[1].length <= level) {
      end = i;
      break;
    }
  }
  const sectionLines = [lines[start]];
  if (sectionContent.trim() !== "") {
    sectionLines.push(...splitLines(sectionContent.replace(/^\n+|\n+$/g, "")));
  }
  return [...lines.slice(0, start), ...sectionLines, ...lines.slice(end)].join("\n");
}

export interface FactUpdate {
  key: string;
  value: string;
  found: boolean;
  changed: boolean;
}

/**
 * Update `key: value` fact lines, scoped to `section` when given. Missing keys
 * fail unless `appendIfMissing` is set.
 */
export function updateMarkdownFacts(
  content: string,
  section: string,
  facts: Record<string, string>,
  appendIfMissing: boolean,
): { content: string; updates: FactUpdate[] } {
  const keys = Object.keys(facts).sort();
  if (keys.length === 0) throw new Error("provide key/value or facts");

  let updated = content;
  const updates: FactUpdate[] = [];
  const missing: string[] = [];
  for (const key of keys) {
    const result = updateFactLine(updated, section, key, facts[key], appendIfMissing);
    updated = result.content;
    updates.push({ key, value: facts[key], found: result.found, changed: result.changed });
    if (!result.found) missing.push(key);
  }
  if (missing.length > 0 && !appendIfMissing) throw new Error(`facts not found: ${missing.join(", ")}`);
  return { content: updated, updates };
}

function updateFactLine(
  content: string,
  section: string,
  key: string,
  value: string,
  appendIfMissing: boolean,
): { content: string; found: boolean; changed: boolean } {
  const lines = splitLines(content);
  const wantedSection = section.trim();
  const wantedKey = key.trim();
  let inSection = wantedSection === "";
  let sectionLevel = 0;
  let insertAfter = -1;

  for (let i = 0; i < lines.length; i++) {
    const match = HEADING_RE.exec(lines[i]);
    if (match) {
      const level = match[1].length;
      const name = match[2].trim();
      if (wantedSection !== "" && name === wantedSection) {
        inSection = true;
        sectionLevel = level;
        insertAfter = i;
        continue;
      }
      if (wantedSection !== "" && inSection && level <= sectionLevel) inSection = false;
    }
    if (!inSection || !lineLooksLikeFact(lines[i], wantedKey)) continue;
    const original = lines[i];
    lines[i] = replaceFactValue(original, wantedKey, value);
    return { content: lines.join("\n"), found: true, changed: lines[i] !== original };
  }

  if (!appendIfMissing) return { content, found: false, changed: false };
  const newLine = `${wantedKey}：${value}`;
  if (wantedSection !== "" && insertAfter >= 0) {
    return {
      content: [...lines.slice(0, insertAfter + 1), newLine, ...lines.slice(insertAfter + 1)].join("\n"),
      found: true,
      changed: true,
    };
  }
  return { content: ensureTrailingNewline(content) + newLine + "\n", found: true, changed: true };
}

function lineLooksLikeFact(line: string, key: string): boolean {
  const trimmed = line.trim().replace(/^- /, "");
  return trimmed.startsWith(key + "：") || trimmed.startsWith(key + ":")
    || trimmed.startsWith(key + " =") || trimmed.startsWith(key + "=");
}

function replaceFactValue(line: string, key: string, value: string): string {
  const index = line.indexOf(key);
  if (index < 0) return line;
  const rest = line.slice(index + key.length);
  let separator = "：";
  if (rest.startsWith(":")) separator = ":";
  else if (rest.startsWith(" =") || rest.startsWith("=")) separator = " =";
  const prefix = line.slice(0, index);
  if (separator === " =") return `${prefix}${key} = ${value}`;
  return `${prefix}${key}${separator}${value}`;
}

/** Compact single-hunk unified diff, truncated to `maxBytes` on a UTF-8 boundary. */
export function unifiedDiff(path: string, oldText: string, newText: string, maxBytes: number): string {
  if (oldText === newText) return "";
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) suffix++;

  const contextLines = 3;
  const start = Math.max(0, prefix - contextLines);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + contextLines);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + contextLines);

  const out: string[] = [
    `--- ${path}`,
    `+++ ${path}`,
    `@@ -${start + 1},${oldEnd - start} +${start + 1},${newEnd - start} @@`,
  ];
  for (let i = start; i < prefix && i < oldLines.length; i++) out.push(" " + oldLines[i]);
  for (let i = prefix; i < oldLines.length - suffix; i++) {
    out.push("-" + oldLines[i]);
    if (maxBytes > 0 && byteLength(out.join("\n") + "\n") >= maxBytes) return truncateUTF8(out.join("\n") + "\n", maxBytes);
  }
  for (let i = prefix; i < newLines.length - suffix; i++) {
    out.push("+" + newLines[i]);
    if (maxBytes > 0 && byteLength(out.join("\n") + "\n") >= maxBytes) return truncateUTF8(out.join("\n") + "\n", maxBytes);
  }
  for (let i = oldLines.length - suffix; i < oldEnd && i < oldLines.length; i++) out.push(" " + oldLines[i]);

  const joined = out.join("\n") + "\n";
  return maxBytes > 0 && byteLength(joined) > maxBytes ? truncateUTF8(joined, maxBytes) : joined;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Cut at `maxBytes` without splitting a UTF-8 sequence. */
function truncateUTF8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= maxBytes) return value;
  let cut = maxBytes;
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
  return new TextDecoder().decode(bytes.slice(0, cut));
}
