import type { CursorSeal } from "../application/search-ports";
import { MAX_CURSOR_LENGTH } from "../constants";

/** HKDF `info` (RFC 5869 section 3.2): keys derived from the same secret for other uses never equal this one. */
const KEY_INFO = "search cursor v1";
/** 96 bits, the IV length NIST SP 800-38D section 8.2 recommends for GCM. */
const IV_BYTES = 12;
const KEY_BITS = 256;
const TAG_BITS = 128;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const AES_GCM = "AES-GCM";

const encoder = new TextEncoder();

/** What the sealed bytes hold: an engine position in canonical base64url sealed as the bytes it encodes (a third shorter), any other as its UTF-8 text. */
const POSITION_FORMAT = { text: 0, base64url: 1 } as const;
const FORMAT_BYTES = 1;
const LENGTH_BYTES = 2;
const HEAD_BYTES = FORMAT_BYTES + LENGTH_BYTES;
const TAG_BYTES = TAG_BITS / 8;

function isCanonicalBase64url(text: string): boolean {
  const isAlphabet = BASE64URL.test(text);
  return (
    isAlphabet && Buffer.from(text, "base64url").toString("base64url") === text
  );
}

/** `format || length || position || zeros`, always `HEAD_BYTES + bodyBytes` long: AES-GCM keeps the plaintext's length, so every cursor is padded to one. */
function plaintextOf(
  position: string,
  bodyBytes: number,
): Uint8Array<ArrayBuffer> {
  const isBinary = isCanonicalBase64url(position);
  const format = isBinary ? POSITION_FORMAT.base64url : POSITION_FORMAT.text;
  const body = isBinary
    ? Buffer.from(position, "base64url")
    : encoder.encode(position);
  if (body.length > bodyBytes) {
    throw new TypeError("a position is longer than a cursor holds");
  }
  const plaintext = new Uint8Array(HEAD_BYTES + bodyBytes);
  const view = new DataView(plaintext.buffer);
  view.setUint8(0, format);
  view.setUint16(FORMAT_BYTES, body.length);
  plaintext.set(body, HEAD_BYTES);
  return plaintext;
}

function isZeros(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte === 0);
}

/** The position a padded plaintext holds; `null` for any other length, a length past the body, padding that is not zeros or an unknown format. */
function positionOf(plaintext: Uint8Array, bodyBytes: number): string | null {
  if (plaintext.length !== HEAD_BYTES + bodyBytes) return null;
  const view = new DataView(plaintext.buffer, plaintext.byteOffset);
  const format = view.getUint8(0);
  const length = view.getUint16(FORMAT_BYTES);
  if (length > bodyBytes) return null;
  const end = HEAD_BYTES + length;
  if (!isZeros(plaintext.subarray(end))) return null;
  const body = Buffer.from(plaintext.subarray(HEAD_BYTES, end));
  if (format === POSITION_FORMAT.base64url) return body.toString("base64url");
  if (format === POSITION_FORMAT.text) return body.toString("utf8");
  return null;
}

function deriveKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle
    .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
    .then((material) =>
      crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new Uint8Array(),
          info: encoder.encode(KEY_INFO),
        },
        material,
        { name: AES_GCM, length: KEY_BITS },
        false,
        ["encrypt", "decrypt"],
      ),
    );
}

function bytesOf(
  cursor: string,
  sealedBytes: number,
): Uint8Array<ArrayBuffer> | null {
  const isWellFormed =
    cursor.length <= MAX_CURSOR_LENGTH && isCanonicalBase64url(cursor);
  if (!isWellFormed) return null;
  const bytes = new Uint8Array(Buffer.from(cursor, "base64url"));
  return bytes.length === sealedBytes ? bytes : null;
}

/**
 * A cursor is `base64url(iv || AES-256-GCM(key, iv, plaintext, aad = scope))`.
 * The engine's position names the last hit's row key, which a caller whose
 * row security hid that row must never read, and the tag binds it to the
 * query that issued it. The plaintext is padded to `positionMaxBytes`, so no
 * cursor tells how long a hidden key is. The key is derived by HKDF-SHA-256
 * from the admin key: replicas sharing it read each other's cursors, and
 * changing it ends every cursor in flight.
 */
export function createAesGcmCursorSeal(
  secret: string,
  positionMaxBytes: number,
): CursorSeal {
  const key = deriveKey(secret);
  const sealedBytes = IV_BYTES + HEAD_BYTES + positionMaxBytes + TAG_BYTES;

  return {
    async seal(scope, position) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const ciphertext = await crypto.subtle.encrypt(
        {
          name: AES_GCM,
          iv,
          additionalData: encoder.encode(scope),
          tagLength: TAG_BITS,
        },
        await key,
        plaintextOf(position, positionMaxBytes),
      );
      return Buffer.concat([iv, new Uint8Array(ciphertext)]).toString(
        "base64url",
      );
    },
    async open(scope, cursor) {
      const bytes = bytesOf(cursor, sealedBytes);
      if (bytes === null) return null;
      try {
        const plaintext = await crypto.subtle.decrypt(
          {
            name: AES_GCM,
            iv: bytes.subarray(0, IV_BYTES),
            additionalData: encoder.encode(scope),
            tagLength: TAG_BITS,
          },
          await key,
          bytes.subarray(IV_BYTES),
        );
        return positionOf(new Uint8Array(plaintext), positionMaxBytes);
      } catch {
        return null;
      }
    },
  };
}
