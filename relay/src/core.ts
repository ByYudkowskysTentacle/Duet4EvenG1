// Relay core: session table, hook state machine, channel binding, verdict
// rules, alerts. Transport-free so it can be tested directly; server.ts wires
// it to HTTP and WebSockets.

import { randomUUID } from "node:crypto";

import { LIMITS } from "./limits.ts";
import type { Logger } from "./log.ts";
import type { PushSender } from "./push.ts";
import type {
  ActionResult,
  Alert,
  AlertKind,
  Behavior,
  PermissionRequest,
  RelayToDevice,
  RelayToPlugin,
  Session,
  SessionState,
} from "./types.ts";
import {
  baseName,
  cleanText,
  isBoundedString,
  isId,
  isObj,
  isRequestId,
  shortId,
  truncate,
} from "./validate.ts";

/** What the core needs from a channel connection. */
export interface ChannelLink {
  /** Returns false if the frame could not be queued (socket not open). */
  send(msg: RelayToPlugin): boolean;
  close(code: number, reason: string): void;
}

interface ChannelRec {
  link: ChannelLink;
  channelId: string;
  cwd: string;
  /** Unknown session_id from hello, preferred when its hook arrives; cleared when released. */
  wanted?: string;
  /** Bound by the cwd fallback although hello named another (unknown/ended) session. */
  fallback: boolean;
  /** Bound session, if any. */
  sessionId?: string;
}

interface SessionRec {
  session_id: string;
  name: string;
  cwd: string;
  state: SessionState;
  last_message?: string;
  updated_at: number;
  pending_permission?: PermissionRequest;
  channel?: ChannelRec;
  recentRequestIds: string[];
}

export interface HelloInput {
  channel_id: string;
  cwd: string;
  session_id?: string;
}

export type HelloOutcome =
  | { ok: true; sessionId?: string }
  | { ok: false; code: number; message: string };

export type HookOutcome = { ok: true; ignored?: boolean } | { ok: false; error: string };

/** Notification types that mean "Claude is waiting for the user". */
export const NEEDS_INPUT_TYPES = new Set([
  "idle_prompt",
  "elicitation_dialog",
  "elicitation_url_dialog",
  "agent_needs_input",
]);

const KNOWN_EVENTS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "Notification",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Interrupt",
  "Stop",
  "StopFailure",
  "SessionEnd",
]);

export interface CoreOptions {
  push: PushSender;
  log: Logger;
  now?: () => number;
  newId?: () => string;
}

export class RelayCore {
  readonly #sessions = new Map<string, SessionRec>();
  readonly #channels = new Set<ChannelRec>();
  readonly #byLink = new Map<ChannelLink, ChannelRec>();
  readonly #instructions = new Map<string, string>(); // message_id -> session_id
  #alerts: Alert[] = [];
  #lastAlertAt = 0;
  readonly #listeners = new Set<(msg: RelayToDevice) => void>();
  readonly #push: PushSender;
  readonly #log: Logger;
  readonly #now: () => number;
  readonly #newId: () => string;

  constructor(opts: CoreOptions) {
    this.#push = opts.push;
    this.#log = opts.log;
    this.#now = opts.now ?? Date.now;
    this.#newId = opts.newId ?? randomUUID;
  }

  // ---------------------------------------------------------------- output

  subscribe(fn: (msg: RelayToDevice) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(msg: RelayToDevice): void {
    for (const fn of this.#listeners) {
      try {
        fn(msg);
      } catch {
        this.#log("listener threw");
      }
    }
  }

  #view(r: SessionRec): Session {
    const s: Session = {
      session_id: r.session_id,
      name: r.name,
      cwd: r.cwd,
      state: r.state,
      updated_at: r.updated_at,
      controllable: r.channel !== undefined,
    };
    if (r.last_message !== undefined) s.last_message = r.last_message;
    if (r.pending_permission) s.pending_permission = { ...r.pending_permission };
    return s;
  }

  #changed(r: SessionRec): void {
    this.#emit({ type: "session", session: this.#view(r) });
  }

  snapshot(): Session[] {
    return [...this.#sessions.values()]
      .sort((a, b) => b.updated_at - a.updated_at)
      .map((r) => this.#view(r));
  }

  getSession(id: string): Session | undefined {
    const r = this.#sessions.get(id);
    return r ? this.#view(r) : undefined;
  }

  alertsSince(since: number): Alert[] {
    return this.#alerts.filter((a) => a.created_at > since).map((a) => ({ ...a }));
  }

  #alert(r: SessionRec, kind: AlertKind, body: string, requestId?: string): void {
    // Strictly increasing timestamps so `?since=<last created_at>` never
    // skips an alert created in the same millisecond.
    const at = Math.max(this.#now(), this.#lastAlertAt + 1);
    this.#lastAlertAt = at;
    const alert: Alert = {
      id: this.#newId(),
      kind,
      session_id: r.session_id,
      title: r.name,
      body: truncate(body, LIMITS.alertBodyChars),
      created_at: at,
    };
    if (requestId !== undefined) alert.request_id = requestId;
    this.#alerts.push(alert);
    if (this.#alerts.length > LIMITS.maxAlerts) {
      this.#alerts = this.#alerts.slice(-LIMITS.maxAlerts);
    }
    this.#log(`alert ${kind} session=${shortId(r.session_id)}`);
    this.#emit({ type: "alert", alert: { ...alert } });
    this.#push.send({ ...alert }).catch(() => this.#log(`push ${this.#push.name} failed`));
  }

  // -------------------------------------------------------------- sessions

  #getOrCreate(id: string, cwd: string | undefined): SessionRec {
    let r = this.#sessions.get(id);
    if (!r) {
      this.#evictIfFull();
      r = {
        session_id: id,
        cwd: cwd ?? "",
        name: cwd ? baseName(cwd) : "unknown",
        state: "idle",
        updated_at: this.#now(),
        recentRequestIds: [],
      };
      this.#sessions.set(id, r);
      this.#log(`session created ${shortId(id)}`);
    }
    return r;
  }

  #evictIfFull(): void {
    if (this.#sessions.size < LIMITS.maxSessions) return;
    const all = [...this.#sessions.values()];
    const ended = all.filter((r) => r.state === "ended");
    const pool = ended.length > 0 ? ended : all;
    const victim = pool.reduce((a, b) => (b.updated_at < a.updated_at ? b : a));
    if (victim.channel) this.#unbind(victim, true);
    this.#sessions.delete(victim.session_id);
    this.#log(`session evicted ${shortId(victim.session_id)}`);
  }

  #clearPending(r: SessionRec): void {
    if (!r.pending_permission) return;
    r.recentRequestIds.push(r.pending_permission.request_id);
    if (r.recentRequestIds.length > LIMITS.recentRequestIds) r.recentRequestIds.shift();
    delete r.pending_permission;
  }

  /** Remove ended sessions older than the TTL. Returns the number removed. */
  sweep(): number {
    const cutoff = this.#now() - LIMITS.endedTtlMs;
    let removed = 0;
    for (const r of [...this.#sessions.values()]) {
      if (r.state === "ended" && r.updated_at <= cutoff) {
        if (r.channel) this.#unbind(r, true);
        this.#sessions.delete(r.session_id);
        for (const [mid, sid] of this.#instructions) {
          if (sid === r.session_id) this.#instructions.delete(mid);
        }
        removed++;
      }
    }
    // The protocol has no "session removed" message; a fresh snapshot lets
    // devices drop what is gone.
    if (removed > 0) this.#emit({ type: "snapshot", sessions: this.snapshot() });
    return removed;
  }

  // ----------------------------------------------------------------- hooks

  applyHook(payload: unknown): HookOutcome {
    if (!isObj(payload)) return { ok: false, error: "body must be a JSON object" };
    const event = payload.hook_event_name;
    if (!isBoundedString(event, 64)) return { ok: false, error: "missing hook_event_name" };
    const sid = payload.session_id;
    if (!isId(sid, LIMITS.idChars)) return { ok: false, error: "missing or invalid session_id" };
    const cwdRaw = payload.cwd;
    if (cwdRaw !== undefined && !isBoundedString(cwdRaw, LIMITS.cwdChars, true)) {
      return { ok: false, error: "invalid cwd" };
    }
    const cwd = typeof cwdRaw === "string" && cwdRaw.length > 0 ? cwdRaw : undefined;

    if (!KNOWN_EVENTS.has(event)) return { ok: true, ignored: true };

    const r = this.#getOrCreate(sid, cwd);
    const prev = r.state;
    const pendingAlerts: Array<[AlertKind, string, string?]> = [];

    switch (event) {
      case "SessionStart": {
        this.#clearPending(r);
        r.state = "idle";
        if (cwd) {
          r.cwd = cwd;
          r.name = baseName(cwd);
        }
        break;
      }
      case "UserPromptSubmit": {
        this.#clearPending(r);
        r.state = "working";
        break;
      }
      case "Notification": {
        const nt = payload.notification_type;
        const message = cleanText(payload.message, LIMITS.notificationMessageChars);
        if (nt === "permission_prompt") {
          r.state = "waiting_permission";
          // A channel permission_request carries a request_id and alerts on
          // its own; alert here only if none is pending (e.g. the session has
          // no channel), so the user still learns that it is blocked.
          if (!r.pending_permission && prev !== "waiting_permission") {
            pendingAlerts.push(["permission", message || "Needs permission"]);
          }
        } else if (typeof nt === "string" && NEEDS_INPUT_TYPES.has(nt)) {
          r.state = "waiting_input";
          const alreadyTold =
            prev === "waiting_input" ||
            (nt === "idle_prompt" && (prev === "done" || prev === "failed"));
          if (!alreadyTold) pendingAlerts.push(["needs_input", message || "Waiting for input"]);
        }
        // Other notification types: no state change.
        break;
      }
      case "Interrupt": {
        // The turn was stopped (Esc, a denial, a rewind...). Stop does not
        // fire, so without this the session would stay "working". The
        // session now waits for the next prompt. No alert: in the common
        // case the user did it themselves.
        this.#clearPending(r);
        if (r.state !== "ended") r.state = "idle";
        break;
      }
      case "PostToolUse":
      case "PostToolUseFailure":
      case "PermissionDenied": {
        // PermissionDenied: the auto-mode classifier refused the call and
        // Claude carries on.
        const tool = payload.tool_name;
        // A parallel tool finishing must not clear a prompt for another tool.
        if (r.pending_permission && r.pending_permission.tool_name !== tool) break;
        this.#clearPending(r);
        r.state = "working";
        break;
      }
      case "Stop": {
        this.#clearPending(r);
        r.state = "done";
        const msg = cleanText(payload.last_assistant_message, LIMITS.lastMessageChars);
        if (msg !== undefined) r.last_message = msg;
        pendingAlerts.push(["finished", msg || "Finished"]);
        break;
      }
      case "StopFailure": {
        this.#clearPending(r);
        r.state = "failed";
        const body =
          cleanText(payload.last_assistant_message, LIMITS.alertBodyChars) ||
          cleanText(payload.error_details, LIMITS.alertBodyChars) ||
          cleanText(payload.error, 64) ||
          "Failed";
        pendingAlerts.push(["failed", body]);
        break;
      }
      case "SessionEnd": {
        this.#clearPending(r);
        r.state = "ended";
        // The channel process may outlive this session id (e.g. /clear starts
        // a new session in the same process), so hold it for rebinding.
        if (r.channel) this.#unbind(r, true);
        break;
      }
    }

    r.updated_at = this.#now();
    this.#log(`hook ${event} session=${shortId(sid)} ${prev}->${r.state}`);

    if (r.state !== "ended" && !r.channel) this.#bindPendingTo(r, cwd);
    this.#changed(r);
    for (const [kind, body, rid] of pendingAlerts) this.#alert(r, kind, body, rid);
    return { ok: true };
  }

  // -------------------------------------------------------------- channels

  channelHello(link: ChannelLink, hello: HelloInput): HelloOutcome {
    if (this.#byLink.has(link)) return { ok: false, code: 4002, message: "duplicate hello" };

    // A reconnect with the same channel_id replaces the old connection and
    // inherits its binding.
    let inherit: string | undefined;
    for (const old of [...this.#channels]) {
      if (old.channelId !== hello.channel_id) continue;
      if (old.sessionId) inherit = old.sessionId;
      this.#dropChannel(old);
      old.link.close(4001, "replaced by a newer connection");
    }

    const named = hello.session_id ? this.#sessions.get(hello.session_id) : undefined;
    const rec: ChannelRec = {
      link,
      channelId: hello.channel_id,
      cwd: hello.cwd,
      // Remember an unknown session id (its first hook may still be on the
      // way, or the relay restarted); an ended one is useless.
      wanted: hello.session_id && !named ? hello.session_id : undefined,
      fallback: false,
    };

    let target: SessionRec | undefined;
    if (named && named.state !== "ended") {
      // Rule 1: a live named session. Never take it from another channel.
      if (named.channel) {
        return { ok: false, code: 4009, message: "session already has a channel" };
      }
      target = named;
    } else {
      // Rule 2: no session_id, or it names an ended/unknown session (the
      // channel process keeps the id it was spawned with, so after /clear a
      // reconnect sends a dead id). Use the binding of the connection this
      // one replaces, else the cwd rule. Only unbound sessions qualify.
      const prev = inherit ? this.#sessions.get(inherit) : undefined;
      target = prev && prev.state !== "ended" && !prev.channel ? prev : this.#bestForCwd(hello.cwd);
      if (target && hello.session_id && target.session_id !== hello.session_id) rec.fallback = true;
    }

    if (!target) {
      const pendingCount = [...this.#channels].filter((c) => !c.sessionId).length;
      if (pendingCount >= LIMITS.maxPendingChannels) {
        return { ok: false, code: 4008, message: "too many unbound channels" };
      }
    }

    this.#channels.add(rec);
    this.#byLink.set(link, rec);
    if (target) {
      this.#bind(target, rec);
      return { ok: true, sessionId: target.session_id };
    }
    this.#log(`channel ${shortId(rec.channelId)} held, waiting for a session`);
    return { ok: true };
  }

  #bestForCwd(cwd: string): SessionRec | undefined {
    let best: SessionRec | undefined;
    for (const r of this.#sessions.values()) {
      if (r.state === "ended" || r.channel || r.cwd !== cwd) continue;
      if (!best || r.updated_at > best.updated_at) best = r;
    }
    return best;
  }

  /**
   * A live session without a channel just received a hook: give it a channel.
   * 1. A channel whose hello named this session, if it is held or only bound
   *    by fallback elsewhere (it moves here: the explicit id wins).
   * 2. Otherwise the oldest held channel for the same cwd.
   */
  #bindPendingTo(r: SessionRec, hookCwd: string | undefined): void {
    const all = [...this.#channels];
    const exact = all.find((c) => c.wanted === r.session_id && (!c.sessionId || c.fallback));
    if (exact) {
      const from = exact.sessionId ? this.#sessions.get(exact.sessionId) : undefined;
      if (from && from.channel === exact) {
        this.#unbind(from, false);
        from.updated_at = this.#now();
        this.#changed(from);
      }
      this.#bind(r, exact, true, false);
      return;
    }
    const byCwd = all.find(
      (c) => !c.sessionId && (c.cwd === r.cwd || (hookCwd !== undefined && c.cwd === hookCwd)),
    );
    if (byCwd) this.#bind(r, byCwd, true, byCwd.wanted !== undefined);
  }

  #bind(r: SessionRec, c: ChannelRec, announce = false, fallback = c.fallback): void {
    r.channel = c;
    c.sessionId = r.session_id;
    c.fallback = fallback;
    this.#log(`channel ${shortId(c.channelId)} bound to session ${shortId(r.session_id)}${fallback ? " (fallback)" : ""}`);
    if (announce) {
      // Late binding: tell the plugin which session it now serves.
      c.link.send({ type: "hello_ok", session_id: r.session_id });
      // The caller emits the session change.
    } else {
      this.#changed(r);
    }
  }

  /** Detach the channel from a session; optionally keep it held for rebinding. */
  #unbind(r: SessionRec, keepHeld: boolean): void {
    const c = r.channel;
    if (!c) return;
    delete r.channel;
    delete c.sessionId;
    c.fallback = false;
    if (keepHeld) {
      c.wanted = undefined;
      c.link.send({ type: "hello_ok" });
    }
    for (const [mid, sid] of this.#instructions) {
      if (sid === r.session_id) this.#instructions.delete(mid);
    }
  }

  #dropChannel(c: ChannelRec): void {
    this.#channels.delete(c);
    this.#byLink.delete(c.link);
    if (c.sessionId) {
      const r = this.#sessions.get(c.sessionId);
      if (r && r.channel === c) {
        this.#unbind(r, false);
        r.updated_at = this.#now();
        this.#changed(r);
      }
    }
  }

  channelClosed(link: ChannelLink): void {
    const c = this.#byLink.get(link);
    if (!c) return;
    this.#log(`channel ${shortId(c.channelId)} closed`);
    this.#dropChannel(c);
  }

  #boundSession(link: ChannelLink): SessionRec | undefined {
    const c = this.#byLink.get(link);
    if (!c?.sessionId) return undefined;
    return this.#sessions.get(c.sessionId);
  }

  isHello(link: ChannelLink): boolean {
    return this.#byLink.has(link);
  }

  channelReply(link: ChannelLink, text: string): { ok: boolean; error?: string } {
    const r = this.#boundSession(link);
    if (!r) return { ok: false, error: "channel is not bound to a session" };
    const clean = cleanText(text, LIMITS.lastMessageChars) ?? "";
    r.last_message = clean;
    r.updated_at = this.#now();
    this.#changed(r);
    this.#alert(r, "reply", clean);
    return { ok: true };
  }

  channelPermissionRequest(link: ChannelLink, req: PermissionRequest): { ok: boolean; error?: string } {
    const r = this.#boundSession(link);
    if (!r) return { ok: false, error: "channel is not bound to a session" };
    if (r.pending_permission?.request_id === req.request_id) return { ok: true }; // duplicate
    if (r.pending_permission) this.#clearPending(r); // superseded
    r.pending_permission = req;
    r.state = "waiting_permission";
    r.updated_at = this.#now();
    this.#changed(r);
    const body = req.input_preview
      ? `${req.tool_name}: ${req.description}\n${req.input_preview}`
      : `${req.tool_name}: ${req.description}`;
    this.#alert(r, "permission", body, req.request_id);
    return { ok: true };
  }

  channelAck(link: ChannelLink, messageId: string): void {
    const r = this.#boundSession(link);
    const sid = this.#instructions.get(messageId);
    if (!r || sid !== r.session_id) return; // unknown or not ours: ignore
    this.#instructions.delete(messageId);
    if (r.state !== "ended" && r.state !== "waiting_permission") {
      r.state = "working";
      r.updated_at = this.#now();
      this.#changed(r);
    }
  }

  // ---------------------------------------------------------------- device

  instruct(sessionId: string, text: string): ActionResult {
    const r = this.#sessions.get(sessionId);
    if (!r) return { ok: false, error: "unknown_session" };
    if (!r.channel) return { ok: false, error: "not_controllable" };
    const messageId = this.#newId();
    if (!r.channel.link.send({ type: "instruction", message_id: messageId, text })) {
      return { ok: false, error: "delivery_failed" };
    }
    this.#instructions.set(messageId, r.session_id);
    while (this.#instructions.size > LIMITS.pendingInstructions) {
      const first = this.#instructions.keys().next().value;
      if (first === undefined) break;
      this.#instructions.delete(first);
    }
    this.#log(`instruction -> session ${shortId(r.session_id)} (${text.length} chars)`);
    return { ok: true };
  }

  verdict(sessionId: string, requestId: string, behavior: Behavior): ActionResult {
    const r = this.#sessions.get(sessionId);
    if (!r) return { ok: false, error: "unknown_session" };
    if (!r.channel) return { ok: false, error: "not_controllable" };
    const pending = r.pending_permission;
    if (!pending || pending.request_id !== requestId) {
      if (r.recentRequestIds.includes(requestId)) return { ok: false, error: "stale_request" };
      return { ok: false, error: pending ? "stale_request" : "no_pending_request" };
    }
    if (!r.channel.link.send({ type: "permission_verdict", request_id: requestId, behavior })) {
      return { ok: false, error: "delivery_failed" };
    }
    this.#clearPending(r);
    r.state = "working";
    r.updated_at = this.#now();
    this.#log(`verdict ${behavior} -> session ${shortId(r.session_id)}`);
    this.#changed(r);
    return { ok: true };
  }
}

/** Validate a plugin's permission request; returns a cleaned copy or undefined. */
export function parsePermissionRequest(v: unknown): PermissionRequest | undefined {
  if (!isObj(v)) return undefined;
  if (!isRequestId(v.request_id)) return undefined;
  if (!isBoundedString(v.tool_name, LIMITS.toolNameChars)) return undefined;
  if (typeof v.description !== "string") return undefined;
  if (v.input_preview !== undefined && typeof v.input_preview !== "string") return undefined;
  return {
    request_id: v.request_id,
    tool_name: cleanText(v.tool_name, LIMITS.toolNameChars)!,
    description: cleanText(v.description, LIMITS.permissionDescriptionChars)!,
    input_preview: cleanText(v.input_preview ?? "", LIMITS.permissionPreviewChars)!,
  };
}
