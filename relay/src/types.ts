// Wire types from docs/PROTOCOL.md (version 1).

export const PROTOCOL_VERSION = 1;

export type SessionState =
  | "idle"
  | "working"
  | "waiting_permission"
  | "waiting_input"
  | "done"
  | "failed"
  | "ended";

export interface PermissionRequest {
  request_id: string;
  tool_name: string;
  description: string;
  input_preview: string;
}

export interface Session {
  session_id: string;
  name: string;
  cwd: string;
  state: SessionState;
  last_message?: string;
  updated_at: number;
  controllable: boolean;
  pending_permission?: PermissionRequest;
}

export type AlertKind = "finished" | "failed" | "needs_input" | "permission" | "reply";

export interface Alert {
  id: string;
  kind: AlertKind;
  session_id: string;
  title: string;
  body: string;
  request_id?: string;
  created_at: number;
}

export type Behavior = "allow" | "deny";

export type DeviceErrorCode =
  | "not_controllable"
  | "unknown_session"
  | "no_pending_request"
  | "stale_request"
  // Not in PROTOCOL.md's list; used for malformed device messages and
  // channel send failures. Listed as deviations in the README.
  | "bad_request"
  | "delivery_failed";

// Relay -> plugin
export type RelayToPlugin =
  | { type: "hello_ok"; session_id?: string }
  | { type: "instruction"; message_id: string; text: string }
  | { type: "permission_verdict"; request_id: string; behavior: Behavior }
  | { type: "error"; message: string };

// Relay -> device
export type RelayToDevice =
  | { type: "snapshot"; sessions: Session[] }
  | { type: "session"; session: Session }
  | { type: "alert"; alert: Alert }
  | { type: "result"; ref: string; ok: boolean; error?: string };

export interface ActionResult {
  ok: boolean;
  error?: DeviceErrorCode;
}

export type PushEnvironment = "sandbox" | "production";
