import { createHash, timingSafeEqual } from "node:crypto";

export type Role = "computer" | "device";

/**
 * Constant-time comparison. Both sides are hashed first so that the
 * comparison takes the same time whatever the lengths are.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** Extract the token from an `Authorization: Bearer <token>` header. */
export function bearer(header: string | string[] | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const m = /^Bearer[ ]+([^\s]+)[ ]*$/i.exec(header);
  return m?.[1];
}

export class Authenticator {
  readonly #computer: string;
  readonly #device: string;

  constructor(computerToken: string, deviceToken: string) {
    this.#computer = computerToken;
    this.#device = deviceToken;
  }

  /** True only if the header carries the token for exactly this role. */
  check(role: Role, header: string | string[] | undefined): boolean {
    const token = bearer(header);
    // Compare against both tokens regardless, so timing does not reveal
    // whether a request used the other role's token.
    const isComputer = token !== undefined && safeEqual(token, this.#computer);
    const isDevice = token !== undefined && safeEqual(token, this.#device);
    return role === "computer" ? isComputer && !isDevice : isDevice && !isComputer;
  }
}
