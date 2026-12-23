import {
  SEARCH_RUNTIME_POSITION_KIND,
  SEARCH_RUNTIME_POSITION_KINDS,
  type SearchRuntimePositionKind,
} from "../constants";

/** Where the next page starts: an engine position (opaque base64url), or an offset into a fused list. */
export type RuntimePosition =
  | {
      readonly kind: typeof SEARCH_RUNTIME_POSITION_KIND.engine;
      readonly engine: string;
    }
  | {
      readonly kind: typeof SEARCH_RUNTIME_POSITION_KIND.typo;
      readonly engine: string;
    }
  | {
      readonly kind: typeof SEARCH_RUNTIME_POSITION_KIND.fused;
      readonly offset: number;
    };

/** One byte of kind, then the engine position's own bytes or a 32-bit offset: binary, so the sealed cursor stays as short as the engine's. */
const OFFSET_BYTES = 4;

function kindAt(byte: number | undefined): SearchRuntimePositionKind | null {
  if (byte === undefined) return null;
  return SEARCH_RUNTIME_POSITION_KINDS[byte] ?? null;
}

function isCanonical(text: string): boolean {
  return Buffer.from(text, "base64url").toString("base64url") === text;
}

export function encodePosition(position: RuntimePosition): string {
  const kind = Uint8Array.of(
    SEARCH_RUNTIME_POSITION_KINDS.indexOf(position.kind),
  );
  if (position.kind === SEARCH_RUNTIME_POSITION_KIND.fused) {
    const offset = Buffer.alloc(OFFSET_BYTES);
    offset.writeUInt32BE(position.offset);
    return Buffer.concat([kind, offset]).toString("base64url");
  }
  if (!isCanonical(position.engine)) {
    throw new TypeError("an engine position is not base64url");
  }
  const engine = Buffer.from(position.engine, "base64url");
  return Buffer.concat([kind, engine]).toString("base64url");
}

/** The position a sealed cursor held; `null` for bytes no position encodes. */
export function decodePosition(text: string): RuntimePosition | null {
  const bytes = Buffer.from(text, "base64url");
  const kind = kindAt(bytes[0]);
  const body = bytes.subarray(1);
  if (kind === null || !body.length) return null;
  if (kind !== SEARCH_RUNTIME_POSITION_KIND.fused) {
    return { kind, engine: body.toString("base64url") };
  }
  if (body.length !== OFFSET_BYTES) return null;
  return { kind, offset: body.readUInt32BE() };
}
