// Text layout approximating the G1 display: 488 px wide, about five lines per
// screen. We model it as a fixed-width page of LINES x cols characters.

import type { Alert, Session, SessionState } from "./protocol.ts";

export const LINES = 5;
/** Rough character count that fits in 488 px at the G1's default font. */
export const DEFAULT_COLS = 40;

/** Word-wrap to `cols`, hard-breaking words longer than a line. */
export function wrap(text: string, cols: number): string[] {
  const out: string[] = [];
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  for (const para of clean.split("\n")) {
    if (para.trim() === "") {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of para.split(/ +/)) {
      if (word === "") continue;
      let w = word;
      while ([...w].length > cols) {
        if (line) {
          out.push(line);
          line = "";
        }
        const chars = [...w];
        out.push(chars.slice(0, cols).join(""));
        w = chars.slice(cols).join("");
      }
      if (w === "") continue;
      const candidate = line ? `${line} ${w}` : w;
      if ([...candidate].length > cols) {
        out.push(line);
        line = w;
      } else {
        line = candidate;
      }
    }
    if (line) out.push(line);
  }
  // Drop trailing blank lines.
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.length > 0 ? out : [""];
}

export function paginate(lines: string[], perPage = LINES): string[][] {
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage));
  return pages.length > 0 ? pages : [[]];
}

function pad(s: string, n: number): string {
  const len = [...s].length;
  return len >= n ? [...s].slice(0, n).join("") : s + " ".repeat(n - len);
}

/** Draw one glasses screen: exactly LINES lines inside a frame, plus a status footer. */
export function frame(lines: string[], cols: number, footer = ""): string {
  const body: string[] = [];
  for (let i = 0; i < LINES; i++) body.push(`|${pad(lines[i] ?? "", cols)}|`);
  const top = `+${"-".repeat(cols)}+`;
  return [top, ...body, top, footer ? ` ${footer}` : ""].join("\n").replace(/\n$/, "");
}

export function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export const STATE_LABEL: Record<SessionState, string> = {
  idle: "idle",
  working: "working",
  waiting_permission: "approve?",
  waiting_input: "needs you",
  done: "done",
  failed: "FAILED",
  ended: "ended",
};

/** One status-board line: marker, name, state, age. */
export function sessionLine(s: Session, now: number, selected: boolean, cols: number): string {
  const marker = selected ? ">" : " ";
  const ctl = s.controllable ? "*" : " ";
  const right = `${STATE_LABEL[s.state].padEnd(9)} ${age(now - s.updated_at).padStart(3)}`;
  const nameWidth = Math.max(4, cols - 4 - right.length);
  return `${marker}${ctl} ${pad(s.name, nameWidth)} ${right}`;
}

export function boardLines(sessions: Session[], now: number, selected: number, cols: number): string[] {
  if (sessions.length === 0) return ["No sessions"];
  return sessions.map((s, i) => sessionLine(s, now, i === selected, cols));
}

export function detailLines(s: Session, cols: number): string[] {
  const head = `${s.name} - ${STATE_LABEL[s.state]}${s.controllable ? " *" : ""}`;
  const lines = [...wrap(head, cols)];
  if (s.pending_permission) {
    const p = s.pending_permission;
    lines.push(...wrap(`Wants: ${p.tool_name}: ${p.description}`, cols));
    if (p.input_preview) lines.push(...wrap(p.input_preview, cols));
  }
  lines.push(...wrap(s.last_message ?? "(no message yet)", cols));
  return lines;
}

const ALERT_HEAD: Record<Alert["kind"], string> = {
  finished: "finished",
  failed: "failed",
  needs_input: "needs you",
  permission: "wants permission",
  reply: "replied",
};

export function alertLines(a: Alert, cols: number): string[] {
  return [...wrap(`${a.title}: ${ALERT_HEAD[a.kind]}`, cols), ...wrap(a.body, cols)];
}

/** Render every page of a text, one frame after another (for non-interactive output). */
export function allPages(lines: string[], cols: number, label = ""): string {
  const pages = paginate(lines);
  return pages
    .map((p, i) => frame(p, cols, `${label}${label ? " " : ""}page ${i + 1}/${pages.length}`))
    .join("\n");
}
