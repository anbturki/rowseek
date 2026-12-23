import { EMBEDDING_FAILURE, SEARCH_VECTOR_DIMENSIONS } from "../constants";
import {
  EmbeddingProviderError,
  type EmbeddingRequest,
  type Embeddings,
} from "./embedding-provider";

interface Entry {
  readonly index: number;
  readonly embedding: readonly number[];
}

function malformed(): never {
  throw new EmbeddingProviderError(EMBEDDING_FAILURE.malformed);
}

function propertyOf(value: unknown, key: string): unknown {
  const isObject = typeof value === "object" && value !== null;
  return isObject && key in value ? Reflect.get(value, key) : undefined;
}

function isFiniteList(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((each) => typeof each === "number" && Number.isFinite(each))
  );
}

function isIndexWithin(index: unknown, count: number): index is number {
  return Number.isInteger(index) && Number(index) >= 0 && Number(index) < count;
}

function entryOf(value: unknown, count: number): Entry {
  const index = propertyOf(value, "index");
  const embedding = propertyOf(value, "embedding");
  const isEntry = isIndexWithin(index, count) && isFiniteList(embedding);
  if (!isEntry) malformed();
  return { index, embedding };
}

/** The most text one number of a vector takes in JSON (`-1.2345678901234567e-123,` and spacing), one entry's fields beside it, and the answer's own (`model`, `usage`). */
const NUMBER_TEXT_BYTES = 32;
const ENTRY_TEXT_BYTES = 256;
const ANSWER_TEXT_BYTES = 65_536;

/** The largest answer `request` can honestly get: every input's vector at the size asked, else the widest a vector may be. */
export function answerByteBound(request: EmbeddingRequest): number {
  const size = request.dimensions ?? SEARCH_VECTOR_DIMENSIONS.maximum;
  const entry = ENTRY_TEXT_BYTES + size * NUMBER_TEXT_BYTES;
  return ANSWER_TEXT_BYTES + request.inputs.length * entry;
}

/** The body read whole as JSON while it stays within `maxBytes`; a longer or unreadable one is malformed. */
export async function answerJsonOf(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) malformed();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(malformed);
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      malformed();
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    malformed();
  }
}

/** Each input's vector placed by its `index`, every index within the inputs: an answer missing one, holding one twice, or of another size than asked is malformed. */
export function embeddingsOfAnswer(
  answer: unknown,
  request: EmbeddingRequest,
): Embeddings {
  const count = request.inputs.length;
  const data = propertyOf(answer, "data");
  if (!Array.isArray(data) || data.length !== count) malformed();
  const placed = new Map<number, readonly number[]>();
  for (const entry of data.map((value) => entryOf(value, count))) {
    if (placed.has(entry.index)) malformed();
    placed.set(entry.index, entry.embedding);
  }
  const vectors = Array.from({ length: count }, (_, at) => placed.get(at));
  const size = request.dimensions ?? vectors[0]?.length;
  const whole = vectors.filter(
    (vector): vector is readonly number[] => vector?.length === size,
  );
  if (whole.length !== count || !size) malformed();
  return { vectors: whole };
}
