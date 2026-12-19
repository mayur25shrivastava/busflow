import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook authenticity: the gateway signs the RAW request body with a secret shared with us
 * (HMAC-SHA256) and sends the result in the `X-Signature` header as `sha256=<hex>`. Anyone who
 * can reach our webhook URL can POST a fake "payment captured" event, so the signature is the
 * only thing standing between the internet and free tickets.
 */
export const SIGNATURE_HEADER = "x-signature";

export function signPayload(secret: string, rawBody: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

/**
 * Constant-time check. `timingSafeEqual` needs equal-length buffers, so a length mismatch is
 * rejected first (which leaks only the length of a public, fixed-size format).
 */
export function verifySignature(secret: string, rawBody: Buffer | string, header: string | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from(signPayload(secret, rawBody));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
