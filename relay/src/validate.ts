// Small input-validation helpers. Everything arriving from the network is
// `unknown` until it passes through one of these.

export type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Session ids, channel ids, refs: printable, no spaces, bounded. */
const ID_RE = /^[A-Za-z0-9._:-]+$/;

export function isId(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max && ID_RE.test(v);
}

/** Permission request ids issued by Claude Code: five lowercase letters. */
export function isRequestId(v: unknown): v is string {
  return typeof v === "string" && /^[a-z]{5}$/.test(v);
}

export function isBoundedString(v: unknown, max: number, allowEmpty = false): v is string {
  return typeof v === "string" && v.length <= max && (allowEmpty || v.length > 0);
}

/** Truncate to at most `max` UTF-16 units without splitting a surrogate pair. */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 1; // leave room for the ellipsis
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return s.slice(0, end) + "…";
}

/** Remove control characters other than newline and tab. */
export function stripControl(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

export function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  return truncate(stripControl(v), max);
}

/** Basename of a POSIX or Windows path. */
export function baseName(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  const last = parts[parts.length - 1];
  return last && last.length > 0 ? last : trimmed || "unknown";
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Short, non-reversible label for logs (never log full ids or bodies). */
export function shortId(id: string): string {
  return id.slice(0, 8);
}
