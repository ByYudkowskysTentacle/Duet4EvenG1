// Screen model for the interactive simulator. Pure: takes relay messages and
// key presses, produces a screen string and actions. The terminal glue is in
// ui.ts.

import type { Alert, RelayMessage, Session } from "./protocol.ts";
import { LINES, alertLines, boardLines, detailLines, frame, paginate } from "./render.ts";

export type Action =
  | { type: "verdict"; sessionId: string; requestId: string; behavior: "allow" | "deny" }
  | { type: "compose"; sessionId: string }
  | { type: "quit" };

type View =
  | { kind: "board" }
  | { kind: "detail"; sessionId: string; page: number; seenAll: boolean }
  | { kind: "alert"; alert: Alert; page: number; seenAll: boolean };

const KEYMAP: Record<string, string> = {
  up: "up",
  k: "up",
  down: "down",
  j: "down",
  right: "next",
  n: "next",
  space: "next",
  left: "prev",
  p: "prev",
  return: "open",
  enter: "open",
  escape: "back",
  backspace: "back",
  b: "back",
  a: "allow",
  d: "deny",
  i: "say",
  q: "quit",
};

export class Glasses {
  readonly cols: number;
  sessions: Session[] = [];
  selected = 0;
  view: View = { kind: "board" };
  queue: Alert[] = [];
  status = "";

  constructor(cols: number) {
    this.cols = cols;
  }

  // ------------------------------------------------------------- messages

  update(msg: RelayMessage): void {
    const selId = this.sessions[this.selected]?.session_id;
    if (msg.type === "snapshot") {
      this.sessions = [...msg.sessions];
    } else if (msg.type === "session") {
      const i = this.sessions.findIndex((s) => s.session_id === msg.session.session_id);
      if (i >= 0) this.sessions[i] = msg.session;
      else this.sessions.push(msg.session);
    } else if (msg.type === "alert") {
      const a = msg.alert;
      // A permission alert with a request_id replaces an earlier one without
      // it for the same session (PROTOCOL.md, "Behaviour settled").
      const replaces = (old: Alert) =>
        a.kind === "permission" && a.request_id !== undefined &&
        old.kind === "permission" && old.request_id === undefined && old.session_id === a.session_id;
      this.queue = this.queue.filter((q) => !replaces(q));
      if (this.view.kind === "alert" && replaces(this.view.alert)) this.#showAlert(a);
      else if (this.view.kind === "alert") this.queue.push(a);
      else this.#showAlert(a);
      return;
    } else {
      return;
    }
    this.sessions.sort((a, b) => b.updated_at - a.updated_at);
    const ni = selId ? this.sessions.findIndex((s) => s.session_id === selId) : -1;
    this.selected = ni >= 0 ? ni : Math.min(this.selected, Math.max(0, this.sessions.length - 1));
  }

  #showAlert(alert: Alert): void {
    const pages = paginate(alertLines(alert, this.cols)).length;
    this.view = { kind: "alert", alert, page: 0, seenAll: pages === 1 };
  }

  // ------------------------------------------------------------------ keys

  /** Handle a key name (as produced by readline keypress). */
  key(name: string): Action | undefined {
    const cmd = KEYMAP[name];
    if (!cmd) return undefined;
    if (cmd === "quit") return { type: "quit" };
    this.status = "";
    const v = this.view;

    if (v.kind === "board") {
      const n = this.sessions.length;
      if (cmd === "up") this.selected = Math.max(0, this.selected - 1);
      else if (cmd === "down") this.selected = Math.min(Math.max(0, n - 1), this.selected + 1);
      else if (cmd === "next") this.selected = Math.min(Math.max(0, n - 1), (Math.floor(this.selected / LINES) + 1) * LINES);
      else if (cmd === "prev") this.selected = Math.max(0, (Math.floor(this.selected / LINES) - 1) * LINES);
      else if (cmd === "open" && n > 0) {
        const s = this.sessions[this.selected]!;
        const pages = paginate(detailLines(s, this.cols)).length;
        this.view = { kind: "detail", sessionId: s.session_id, page: 0, seenAll: pages === 1 };
      } else if (cmd === "say" && n > 0) {
        return this.#compose(this.sessions[this.selected]!);
      }
      return undefined;
    }

    const lines = this.#lines();
    const pages = paginate(lines).length;
    if (cmd === "next" || cmd === "down") {
      v.page = Math.min(pages - 1, v.page + 1);
      if (v.page === pages - 1) v.seenAll = true;
      return undefined;
    }
    if (cmd === "prev" || cmd === "up") {
      v.page = Math.max(0, v.page - 1);
      return undefined;
    }
    if (cmd === "back") {
      this.back();
      return undefined;
    }

    const session = this.#viewSession();
    if (cmd === "say") return session ? this.#compose(session) : undefined;
    if (cmd === "allow" || cmd === "deny") {
      const target = this.#permissionTarget();
      if (!target) {
        this.status = v.kind === "alert" && v.alert.kind === "permission" ? "answer this one at the terminal" : "nothing to approve";
        return undefined;
      }
      if (cmd === "allow" && !v.seenAll) {
        this.status = "page to the end before allowing";
        return undefined;
      }
      return { type: "verdict", sessionId: target.sessionId, requestId: target.requestId, behavior: cmd };
    }
    return undefined;
  }

  /** Leave the current view: next queued alert, else the board. */
  back(): void {
    const nextAlert = this.queue.shift();
    if (nextAlert) this.#showAlert(nextAlert);
    else this.view = { kind: "board" };
  }

  #compose(s: Session): Action | undefined {
    if (!s.controllable) {
      this.status = `${s.name} has no channel`;
      return undefined;
    }
    return { type: "compose", sessionId: s.session_id };
  }

  #viewSession(): Session | undefined {
    const v = this.view;
    const id = v.kind === "detail" ? v.sessionId : v.kind === "alert" ? v.alert.session_id : undefined;
    return id ? this.sessions.find((s) => s.session_id === id) : undefined;
  }

  #permissionTarget(): { sessionId: string; requestId: string } | undefined {
    const v = this.view;
    if (v.kind === "alert" && v.alert.kind === "permission" && v.alert.request_id) {
      return { sessionId: v.alert.session_id, requestId: v.alert.request_id };
    }
    if (v.kind === "detail") {
      const s = this.#viewSession();
      if (s?.pending_permission) return { sessionId: s.session_id, requestId: s.pending_permission.request_id };
    }
    return undefined;
  }

  // ---------------------------------------------------------------- render

  #lines(now = Date.now()): string[] {
    const v = this.view;
    if (v.kind === "board") return boardLines(this.sessions, now, this.selected, this.cols);
    if (v.kind === "alert") return alertLines(v.alert, this.cols);
    const s = this.sessions.find((x) => x.session_id === v.sessionId);
    return s ? detailLines(s, this.cols) : ["(session gone)"];
  }

  screen(now = Date.now()): string {
    const v = this.view;
    const pages = paginate(this.#lines(now));
    const page = v.kind === "board" ? Math.floor(this.selected / LINES) : Math.min(v.page, pages.length - 1);
    let hint: string;
    if (v.kind === "board") {
      hint = `board ${page + 1}/${pages.length}  j/k move  enter open  i say  q quit`;
    } else {
      const canAnswer = this.#permissionTarget() !== undefined;
      const base = `${v.kind} ${page + 1}/${pages.length}  n/p page  b back`;
      hint = canAnswer ? `${base}  ${v.seenAll ? "a allow" : "(page to end to allow)"}  d deny` : `${base}  i say`;
      if (this.queue.length > 0) hint += `  +${this.queue.length} alert(s)`;
    }
    const footer = this.status ? `${hint}\n ${this.status}` : hint;
    return frame(pages[page] ?? [], this.cols, footer);
  }
}
