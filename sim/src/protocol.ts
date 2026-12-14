// Device-side view of docs/PROTOCOL.md. Kept separate from relay/ so the
// simulator is an independent client of the wire contract.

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

export interface Alert {
  id: string;
  kind: "finished" | "failed" | "needs_input" | "permission" | "reply";
  session_id: string;
  title: string;
  body: string;
  request_id?: string;
  created_at: number;
}

export type RelayMessage =
  | { type: "snapshot"; sessions: Session[] }
  | { type: "session"; session: Session }
  | { type: "alert"; alert: Alert }
  | { type: "result"; ref: string; ok: boolean; error?: string };

export interface Result {
  ok: boolean;
  error?: string;
}
