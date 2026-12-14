// Entry point of the g1 channel server. Claude Code spawns it over stdio
// (see .mcp.json); it must write nothing but MCP frames to stdout.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.ts";
import { guardStdout, log, registerSecret } from "./log.ts";
import { RelayClient } from "./relay-client.ts";
import { createChannelServer } from "./server.ts";

async function main(): Promise<void> {
  guardStdout();
  const config = loadConfig();
  registerSecret(config.token ?? undefined);

  let relay: RelayClient | null = null;
  const problems = config.channelActive
    ? config.problems
    : [`the g1 channel is not enabled in this session (${config.channelActiveReason})`];
  const { mcp, handleRelayFrame } = createChannelServer(() => relay, problems);

  let shuttingDown = false;
  const shutdown = (why: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`shutting down (${why})`);
    relay?.stop();
    void mcp.close().catch(() => {});
    // Give stderr a moment to flush, then leave even if a handle is still open.
    setTimeout(() => process.exit(0), 50).unref();
  };

  await mcp.connect(new StdioServerTransport());

  // Claude Code closes our stdin when the session ends: exit instead of
  // lingering and reconnecting to the relay forever.
  process.stdin.on("end", () => shutdown("stdin closed"));
  process.stdin.on("close", () => shutdown("stdin closed"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  if (!config.channelActive) {
    // Hooks still report this session; it just is not controllable from the glasses.
    log.info(`not connecting to the relay: ${config.channelActiveReason}`);
    return;
  }
  if (config.problems.length > 0 || !config.channelUrl || !config.token) {
    log.error(`relay connection disabled: ${config.problems.join("; ")}`);
    return;
  }

  relay = new RelayClient({
    url: config.channelUrl,
    token: config.token,
    channelId: config.channelId,
    cwd: config.cwd,
    sessionId: config.sessionId,
    reconnectMinMs: config.reconnectMinMs,
    reconnectMaxMs: config.reconnectMaxMs,
    heartbeatMs: config.heartbeatMs,
    maxQueue: config.maxQueue,
    onFrame: (frame) => {
      handleRelayFrame(frame).catch((e) => log.error(`failed to handle ${frame.type} frame:`, e));
    },
  });
  log.info(
    `starting (${config.channelActiveReason}): channel ${config.channelId}, cwd ${config.cwd}` +
      (config.sessionId ? `, session ${config.sessionId}` : ", no session id from Claude Code"),
  );
  relay.start();
}

main().catch((e) => {
  log.error("fatal:", e);
  process.exit(1);
});
