import type { Alert, PushEnvironment } from "./types.ts";

export interface PushRegistration {
  token: string;
  environment: PushEnvironment;
}

/** Every alert is handed to the push sender. */
export interface PushSender {
  readonly name: string;
  register(reg: PushRegistration): void;
  send(alert: Alert): Promise<void>;
  close(): void;
}

/** Default: accepts registrations and drops everything. */
export class NoopPushSender implements PushSender {
  readonly name = "noop";
  register(_reg: PushRegistration): void {}
  async send(_alert: Alert): Promise<void> {}
  close(): void {}
}

/** APNs device tokens are hex strings (currently 64 chars; allow growth). */
export function isApnsDeviceToken(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-fA-F]{32,200}$/.test(v);
}

export function isPushEnvironment(v: unknown): v is PushEnvironment {
  return v === "sandbox" || v === "production";
}
