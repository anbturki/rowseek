import type { EmbeddingFailure } from "../constants";

/** Texts to embed with one model: `dimensions` asks for shorter vectors than the model's own, `null` for its own size. */
export interface EmbeddingRequest {
  readonly model: string;
  readonly dimensions: number | null;
  readonly inputs: readonly string[];
}

/** One vector per input, in the inputs' order. */
export interface Embeddings {
  readonly vectors: readonly (readonly number[])[];
}

/** A provider call that failed, named in our words: never the provider's text, which may echo the request or the key. */
export class EmbeddingProviderError extends Error {
  constructor(readonly failure: EmbeddingFailure) {
    super(`the embedding provider failed: ${failure}`);
    this.name = "EmbeddingProviderError";
  }
}

/** One call is one provider request; no inputs answer no vectors without one. Every failure is an `EmbeddingProviderError`. */
export interface EmbeddingProvider {
  embed(request: EmbeddingRequest): Promise<Embeddings>;
}
