/**
 * Isomorphic ID generators (Node 20+ and modern browsers via Web Crypto).
 *
 * - `ann_...`, `job_...`, `chg_...` use TypeID: a type prefix + 26-char
 *   lowercase Crockford Base32 encoding of an RFC 9562 monotonic UUIDv7.
 *   IDs are URL/DOM-attribute safe and sort lexicographically in creation order,
 *   even when dozens of changes are created within the same millisecond.
 * - `srv_...` uses 128 bits of pure CSPRNG (UUIDv4 entropy, no timestamp) in
 *   the same 26-char Base32 alphabet for dev-server process incarnation checks.
 */

const TYPEID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export type TimeOrderedIdPrefix = "ann" | "job" | "chg";
export type RandomIdPrefix = "srv";
export type EntityIdPrefix = TimeOrderedIdPrefix | RandomIdPrefix;

let lastTimestampMs = -1;
let monotonicRandA = 0;

function fillRandom(buf: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

/**
 * Encode 16 bytes (128 bits) into a 26-character TypeID Base32 string
 * (2 leading zero bits + 128 bits = 130 bits = 26 * 5-bit symbols).
 * Preserves exact big-endian lexicographical ordering of the 16-byte input.
 */
export function encodeBase32_128(bytes: Uint8Array): string {
  if (bytes.length !== 16) {
    throw new Error(`Expected 16 bytes, got ${bytes.length}`);
  }
  let value = 0n;
  for (let i = 0; i < 16; i++) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  const chars = new Array<string>(26);
  for (let i = 25; i >= 0; i--) {
    chars[i] = TYPEID_ALPHABET[Number(value & 31n)];
    value >>= 5n;
  }
  return chars.join("");
}

/**
 * Generate an RFC 9562 UUIDv7 16-byte buffer with a 12-bit monotonic counter
 * (`rand_a`) so multiple IDs generated in the same millisecond remain strictly
 * ordered while keeping 62 fresh CSPRNG bits (`rand_b`) per ID.
 */
export function createUuidV7Bytes(nowMs: number = Date.now()): Uint8Array {
  const bytes = new Uint8Array(16);
  fillRandom(bytes);

  let ts = Math.max(0, Math.floor(nowMs));
  if (ts === lastTimestampMs) {
    monotonicRandA += 1;
    if (monotonicRandA > 0x0fff) {
      // Counter exhausted within 1ms; advance logical clock by 1ms
      ts += 1;
      lastTimestampMs = ts;
      monotonicRandA = ((bytes[6] & 0x07) << 8) | bytes[7];
    }
  } else if (ts < lastTimestampMs) {
    // Guard against minor wall-clock rollback
    ts = lastTimestampMs;
    monotonicRandA += 1;
    if (monotonicRandA > 0x0fff) {
      ts += 1;
      lastTimestampMs = ts;
      monotonicRandA = ((bytes[6] & 0x07) << 8) | bytes[7];
    }
  } else {
    lastTimestampMs = ts;
    // Seed 11 bits (0..2047) so at least 2048 monotonic steps fit in this ms
    monotonicRandA = ((bytes[6] & 0x07) << 8) | bytes[7];
  }

  const tsBig = BigInt(ts);
  bytes[0] = Number((tsBig >> 40n) & 0xffn);
  bytes[1] = Number((tsBig >> 32n) & 0xffn);
  bytes[2] = Number((tsBig >> 24n) & 0xffn);
  bytes[3] = Number((tsBig >> 16n) & 0xffn);
  bytes[4] = Number((tsBig >> 8n) & 0xffn);
  bytes[5] = Number(tsBig & 0xffn);

  // Version 7 (0b0111) + 12-bit monotonic rand_a
  bytes[6] = 0x70 | ((monotonicRandA >> 8) & 0x0f);
  bytes[7] = monotonicRandA & 0xff;

  // RFC 9562 variant (0b10xx_xxxx) + 62-bit random rand_b
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  return bytes;
}

/**
 * Create a time-ordered, URL/DOM-safe TypeID (`ann_...`, `job_...`, `chg_...`).
 */
export function createTypeId<P extends TimeOrderedIdPrefix>(
  prefix: P,
  nowMs?: number
): `${P}_${string}` {
  return `${prefix}_${encodeBase32_128(createUuidV7Bytes(nowMs))}`;
}

/**
 * Create a pure-random 128-bit Base32 ID (`srv_...`) with no embedded timestamp.
 */
export function createRandomId<P extends RandomIdPrefix>(
  prefix: P
): `${P}_${string}` {
  const bytes = fillRandom(new Uint8Array(16));
  // Set UUIDv4 version/variant bits for structural consistency
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return `${prefix}_${encodeBase32_128(bytes)}`;
}

const TYPEID_BODY_RE = /^[0-7][0123456789abcdefghjkmnpqrstvwxyz]{25}$/;

export function isValidPrefixedId(
  value: unknown,
  expectedPrefix?: EntityIdPrefix
): value is string {
  if (typeof value !== "string") return false;
  const idx = value.indexOf("_");
  if (idx <= 0) return false;
  const prefix = value.slice(0, idx);
  const body = value.slice(idx + 1);
  if (expectedPrefix && prefix !== expectedPrefix) return false;
  if (
    prefix !== "ann" &&
    prefix !== "job" &&
    prefix !== "chg" &&
    prefix !== "srv"
  ) {
    return false;
  }
  return TYPEID_BODY_RE.test(body);
}
