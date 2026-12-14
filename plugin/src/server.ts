import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { log } from "./log.ts";
import { MAX_INSTRUCTION_CHARS, MAX_PERMISSION_FIELD_CHARS, MAX_REPLY_CHARS } from "./protocol.ts";
import type { InboundFrame, OutboundFrame } from "./protocol.ts";
import type { SendResult } from "./relay-client.ts";

export const SERVER_NAME = "g1";
export const SERVER_VERSION = "0.1.0";

export const INSTRUCTIONS = [
  'Messages in <channel> tags from the g1 channel (source "plugin:g1:g1", with via="g1_glasses") come from the user, who is away from the keyboard and speaking through Even G1 smart glasses.',
  "Each message is a voice transcript the user confirmed before sending, so expect short, informal text and occasional transcription mistakes; read it as the user's own instruction for this session.",
  "When you finish what the message asks, or need to tell the user something, call the g1 reply tool.",
  "The glasses show about five short lines on a tiny display, so a reply must be very short: one or two plain sentences, ideally under 200 characters.",
  "Plain text only: no Markdown, code blocks, tables, lists, links, or emoji. Lead with the outcome (done, failed, need a decision) and give file names or numbers only when they matter.",
  "If you need a decision, ask one yes/no question. Do not paste code, diffs, or logs into a reply.",
].join(" ");

const PermissionRequestSchema = z.object({
  method: z.literal("notifications/claude/channel/permission_request"),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string(),
    description: z.string(),
    input_preview: z.string(),
  }),
});

export interface RelayLink {
  readonly connected: boolean;
  send(frame: OutboundFrame): SendResult;
}

/**
 * Build the MCP server. `getRelay` returns null when the relay is not
 * configured (missing env vars), in which case the reply tool reports that.
 */
export function createChannelServer(getRelay: () => RelayLink | null, configProblems: string[]) {
  const mcp = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        experimental: {
          "claude/channel": {},
          // Safe to declare: every frame on the relay socket comes from a device the
          // relay authenticated with G1_DEVICE_TOKEN (see handleRelayFrame below).
          "claude/channel/permission": {},
        },
        tools: {},
      },
      instructions: INSTRUCTIONS,
    },
  );

  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "reply",
        description:
          "Send a short plain-text message to the user's Even G1 glasses (about five short lines). " +
          "Use it to answer a g1 channel message or report the outcome. Keep it under 200 characters, no Markdown.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string", description: "Plain text to show on the glasses. One or two short sentences." },
          },
          required: ["text"],
        },
      },
    ],
  }));

  mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name !== "reply") {
      return { isError: true, content: [{ type: "text", text: `unknown tool: ${req.params.name}` }] };
    }
    const text = (req.params.arguments as { text?: unknown } | undefined)?.text;
    if (typeof text !== "string" || text.trim() === "") {
      return { isError: true, content: [{ type: "text", text: "reply needs a non-empty text argument" }] };
    }
    const relay = getRelay();
    if (!relay) {
      return {
        isError: true,
        content: [{ type: "text", text: `g1 relay is not available: ${configProblems.join("; ")}` }],
      };
    }
    let body = text.trim();
    const truncated = body.length > MAX_REPLY_CHARS;
    if (truncated) body = body.slice(0, MAX_REPLY_CHARS);
    const result = relay.send({ type: "reply", text: body });
    if (result === "too_large") {
      return { isError: true, content: [{ type: "text", text: "reply too large to send; make it much shorter" }] };
    }
    const status = result === "sent" ? "sent to glasses" : "relay offline; reply queued and will be sent when it reconnects";
    return {
      content: [{ type: "text", text: truncated ? `${status} (cut to ${MAX_REPLY_CHARS} characters; keep replies short)` : status }],
    };
  });

  mcp.setNotificationHandler(PermissionRequestSchema, async ({ params }) => {
    const relay = getRelay();
    if (!relay) {
      log.warn(`permission request ${params.request_id} not relayed: relay not configured`);
      return;
    }
    const result = relay.send({
      type: "permission_request",
      request: {
        request_id: params.request_id,
        tool_name: params.tool_name,
        description: params.description.slice(0, MAX_PERMISSION_FIELD_CHARS),
        input_preview: params.input_preview.slice(0, MAX_PERMISSION_FIELD_CHARS),
      },
    });
    log.info(`permission request ${params.request_id} (${params.tool_name}) ${result}`);
  });

  // Recently delivered instruction ids, so a frame the relay re-sends after a
  // reconnect (because our ack was lost) is acked again but not delivered twice.
  const seen = new Set<string>();
  const remember = (id: string) => {
    seen.add(id);
    if (seen.size > 500) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  };

  /**
   * Handle one frame from the relay.
   *
   * Trust boundary: the relay is the sender gate. It only forwards instructions
   * and verdicts that arrived from a device holding G1_DEVICE_TOKEN, and this
   * socket is itself authenticated with G1_COMPUTER_TOKEN over an outbound
   * connection we opened. So frames on this socket are treated as coming from
   * the user, without a second sender allowlist here.
   */
  async function handleRelayFrame(frame: InboundFrame): Promise<void> {
    const relay = getRelay();
    switch (frame.type) {
      case "hello_ok":
        // Can arrive several times: without session_id while the relay holds the
        // channel unbound (start-up, after SessionEnd or /clear), and again with
        // session_id whenever it binds. Always a status update, never an error.
        log.info(
          frame.session_id
            ? `relay bound channel to session ${frame.session_id}`
            : "relay holds channel, not yet bound to a session",
        );
        return;
      case "error":
        log.warn(`relay error: ${frame.message}`);
        return;
      case "instruction": {
        if (seen.has(frame.message_id)) {
          log.info(`instruction ${frame.message_id} already delivered; re-acking`);
          relay?.send({ type: "ack", message_id: frame.message_id });
          return;
        }
        let text = frame.text;
        if (text.length > MAX_INSTRUCTION_CHARS) {
          log.warn(`instruction ${frame.message_id} truncated to ${MAX_INSTRUCTION_CHARS} characters`);
          text = text.slice(0, MAX_INSTRUCTION_CHARS);
        }
        remember(frame.message_id); // before the await, so a duplicate arriving meanwhile is caught
        try {
          // Resolves once the notification is written to stdout (Claude Code does not ack).
          await mcp.notification({
            method: "notifications/claude/channel",
            params: { content: text, meta: { message_id: frame.message_id, via: "g1_glasses" } },
          });
        } catch (e) {
          seen.delete(frame.message_id); // not delivered: let a re-send try again
          throw e;
        }
        relay?.send({ type: "ack", message_id: frame.message_id });
        return;
      }
      case "permission_verdict":
        await mcp.notification({
          method: "notifications/claude/channel/permission",
          params: { request_id: frame.request_id, behavior: frame.behavior },
        });
        log.info(`verdict ${frame.behavior} for ${frame.request_id} passed to Claude Code`);
        return;
    }
  }

  return { mcp, handleRelayFrame };
}
