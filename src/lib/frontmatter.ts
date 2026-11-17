/** Minimal YAML-ish frontmatter parse/build, matching the Go version's --- delimiters. */

export interface Frontmatter {
  [key: string]: string;
}

export function splitFrontmatter(content: string): { frontmatter: Frontmatter; body: string } {
  const fm: Frontmatter = {};
  if (!content.startsWith("---")) return { frontmatter: fm, body: content };
  const end = content.indexOf("\n---", 3);
  if (end < 0) return { frontmatter: fm, body: content };
  const header = content.slice(3, end).replace(/^\n/, "");
  const body = content.slice(end + 4).replace(/^\n/, "");
  for (const line of header.split("\n")) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (!key) continue;
    // Strip simple quotes.
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fm[key] = value;
  }
  return { frontmatter: fm, body };
}

export function buildFrontmatter(fm: Frontmatter, body: string): string {
  const lines = Object.entries(fm)
    .filter(([k]) => k && !k.includes("\n"))
    .map(([k, v]) => `${k}: ${String(v).replace(/\n/g, " ")}`);
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

export function metadataFrom(fm: Frontmatter): { scope?: string; status?: string; confidence?: string } {
  return {
    scope: fm.scope,
    status: fm.status,
    confidence: fm.confidence,
  };
}
