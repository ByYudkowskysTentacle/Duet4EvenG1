export const MIN_TOKEN_LENGTH = 16;

export interface ApnsConfig {
  keyPath: string;
  keyId: string;
  teamId: string;
  topic: string;
  includeBody: boolean;
}

export interface Config {
  port: number;
  host: string;
  computerToken: string;
  deviceToken: string;
  apns?: ApnsConfig;
  quiet: boolean;
}

export class ConfigError extends Error {}

function checkToken(name: string, value: string | undefined): string {
  if (value === undefined || value === "") throw new ConfigError(`${name} is not set`);
  if (value.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(`${name} must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  if (/\s/.test(value)) throw new ConfigError(`${name} must not contain whitespace`);
  return value;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const computerToken = checkToken("G1_COMPUTER_TOKEN", env.G1_COMPUTER_TOKEN);
  const deviceToken = checkToken("G1_DEVICE_TOKEN", env.G1_DEVICE_TOKEN);
  if (computerToken === deviceToken) {
    throw new ConfigError("G1_COMPUTER_TOKEN and G1_DEVICE_TOKEN must differ");
  }

  const portText = env.PORT ?? "8787";
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError("PORT must be an integer between 0 and 65535");
  }

  const host = env.HOST ?? "127.0.0.1";

  let apns: ApnsConfig | undefined;
  const apnsVars = {
    keyPath: env.APNS_KEY_PATH,
    keyId: env.APNS_KEY_ID,
    teamId: env.APNS_TEAM_ID,
    topic: env.APNS_TOPIC,
  };
  const setCount = Object.values(apnsVars).filter((v) => v !== undefined && v !== "").length;
  if (setCount === 4) {
    apns = {
      keyPath: apnsVars.keyPath!,
      keyId: apnsVars.keyId!,
      teamId: apnsVars.teamId!,
      topic: apnsVars.topic!,
      includeBody: env.APNS_INCLUDE_BODY === "1",
    };
  } else if (setCount > 0) {
    throw new ConfigError(
      "APNs is partly configured: set all of APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC, or none",
    );
  }

  return { port, host, computerToken, deviceToken, apns, quiet: env.G1_LOG === "quiet" };
}
