// Frames exchanged with the relay on WebSocket /v1/channel.
// Source of truth: docs/PROTOCOL.md ("Channel plugin <-> relay"), protocol version 1.

export const PROTOCOL_VERSION = 1;

/** Claude Code issues five lowercase letters a-z without "l". */
export const REQUEST_ID_RE = /^[a-km-z]{5}$/;

/** The relay closes a channel socket (1009) on a frame above 256 KiB (relay/README.md). */
export const MAX_FRAME_BYTES = 256 * 1024;

/** Reply text cap: well under the frame limit; the glasses show far less anyway. */
export const MAX_REPLY_CHARS = 4000;

/** Permission request field cap; the relay truncates input_preview at 8000 characters. */
export const MAX_PERMISSION_FIELD_CHARS = 8000;

/** Instruction text cap from docs/PROTOCOL.md ("Rules"). */
export const MAX_INSTRUCTION_CHARS = 4000;

export interface PermissionRequest {
  request_id: string;
  tool_name: string;
  description: string;
  input_preview: string;
}

// Plugin -> relay
export type HelloFrame = {
  type: "hello";
  protocol: number;
  channel_id: string;
  cwd: string;
  session_id?: string;
};
export type ReplyFrame = { type: "reply"; text: string };
export type PermissionRequestFrame = { type: "permission_request"; request: PermissionRequest };
export type AckFrame = { type: "ack"; message_id: string };
export type OutboundFrame = HelloFrame | ReplyFrame | PermissionRequestFrame | AckFrame;

// Relay -> plugin
export type HelloOkFrame = { type: "hello_ok"; session_id?: string };
export type InstructionFrame = { type: "instruction"; message_id: string; text: string };
export type PermissionVerdictFrame = {
  type: "permission_verdict";
  request_id: string;
  behavior: "allow" | "deny";
};
export type ErrorFrame = { type: "error"; message: string };
export type InboundFrame = HelloOkFrame | InstructionFrame | PermissionVerdictFrame | ErrorFrame;

const isStr = (v: unknown): v is string => typeof v === "string";

/**
 * Parse and validate one text frame from the relay. Returns null for anything
 * malformed or unknown, together with a reason for the log.
 */
export function parseInbound(raw: string): { frame: InboundFrame } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: "frame is not JSON" };
  }
  if (!data || typeof data !== "object") return { error: "frame is not an object" };
  const f = data as Record<string, unknown>;
  switch (f.type) {
    case "hello_ok":
      if (f.session_id !== undefined && !isStr(f.session_id)) return { error: "hello_ok.session_id not a string" };
      return { frame: { type: "hello_ok", session_id: f.session_id as string | undefined } };
    case "instruction":
      if (!isStr(f.message_id) || f.message_id.length === 0) return { error: "instruction.message_id missing" };
      if (!isStr(f.text)) return { error: "instruction.text missing" };
      return { frame: { type: "instruction", message_id: f.message_id, text: f.text } };
    case "permission_verdict":
      if (!isStr(f.request_id) || !REQUEST_ID_RE.test(f.request_id.toLowerCase()))
        return { error: "permission_verdict.request_id invalid" };
      if (f.behavior !== "allow" && f.behavior !== "deny") return { error: "permission_verdict.behavior invalid" };
      return {
        frame: { type: "permission_verdict", request_id: f.request_id.toLowerCase(), behavior: f.behavior },
      };
    case "error":
      return { frame: { type: "error", message: isStr(f.message) ? f.message : "(no message)" } };
    default:
      return { error: `unknown frame type ${JSON.stringify(f.type)}` };
  }
}
