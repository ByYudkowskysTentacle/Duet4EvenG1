import { ApnsPushSender } from "./apns.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { consoleLogger, silentLogger } from "./log.ts";
import { NoopPushSender, type PushSender } from "./push.ts";
import { createRelay } from "./server.ts";

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(`g1-relay: ${err.message}\n`);
    process.exit(1);
  }
  throw err;
}

const log = config.quiet ? silentLogger : consoleLogger;

let push: PushSender = new NoopPushSender();
if (config.apns) {
  try {
    push = new ApnsPushSender(config.apns, log);
  } catch {
    process.stderr.write("g1-relay: could not load the APNs key (APNS_KEY_PATH)\n");
    process.exit(1);
  }
}

const relay = createRelay({
  computerToken: config.computerToken,
  deviceToken: config.deviceToken,
  push,
  log,
});

const addr = await relay.listen(config.port, config.host);
log(`g1-relay listening on http://${addr.address}:${addr.port} (push: ${push.name})`);

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    log("shutting down");
    void relay.close().then(() => process.exit(0));
  });
}
