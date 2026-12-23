import type { SearchEmbedders } from "../application/search-ports";
import {
  EMBEDDING_ENDPOINT_CATALOGUE,
  EMBEDDING_MODEL_CATALOGUE,
  type EmbeddingEndpoint,
} from "../constants";
import { AppError } from "../errors";
import {
  createOpenAICompatibleEmbeddingProvider,
  type EmbeddingFetch,
} from "./openai-compatible-embedding-provider";

/** Each endpoint as configured; `null` where it was given neither a key nor a URL. */
export type EmbeddingEndpointSettings = Readonly<
  Record<
    EmbeddingEndpoint,
    { readonly url: string | null; readonly apiKey: string | null }
  >
>;

export interface ConfiguredEmbeddersConfig {
  readonly endpoints: EmbeddingEndpointSettings;
  readonly timeoutMs: number;
  readonly fetch: EmbeddingFetch;
}

/** The model's endpoint as this server reaches it. The size is asked for only when it is not the model's own. */
export function createConfiguredEmbedders(
  config: ConfiguredEmbeddersConfig,
): SearchEmbedders {
  return {
    async embedderFor({ vector }) {
      const embedding = vector?.embedding ?? null;
      if (vector === null || embedding === null) return null;
      const model = EMBEDDING_MODEL_CATALOGUE[embedding.model];
      const endpoint = EMBEDDING_ENDPOINT_CATALOGUE[model.endpoint];
      const { url, apiKey } = config.endpoints[model.endpoint];
      const baseUrl = url ?? endpoint.defaultBaseUrl;
      const isMissingKey = endpoint.needsKey && apiKey === null;
      if (baseUrl === null || isMissingKey) {
        throw new AppError("search_embedding_unavailable");
      }
      const provider = createOpenAICompatibleEmbeddingProvider({
        baseUrl,
        apiKey,
        timeoutMs: config.timeoutMs,
        fetch: config.fetch,
      });
      const isNative = vector.dimensions === model.nativeDimensions;
      const dimensions = isNative ? null : vector.dimensions;
      return {
        embed: async (inputs) => {
          const request = { model: model.model, dimensions, inputs };
          return (await provider.embed(request)).vectors;
        },
      };
    },
  };
}
