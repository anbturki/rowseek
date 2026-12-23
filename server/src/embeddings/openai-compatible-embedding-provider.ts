import { EMBEDDING_FAILURE, type EmbeddingFailure } from "../constants";
import {
  type EmbeddingProvider,
  EmbeddingProviderError,
  type EmbeddingRequest,
  type Embeddings,
} from "./embedding-provider";
import {
  answerByteBound,
  answerJsonOf,
  embeddingsOfAnswer,
} from "./openai-compatible-embedding-answer";

/** The one call shape the adapter makes. */
export type EmbeddingFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface OpenAICompatibleEmbeddingConfig {
  /** Ends before `/embeddings`: `https://api.openai.com/v1`, `http://ollama:11434/v1`. */
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly timeoutMs: number;
  readonly fetch: EmbeddingFetch;
}

/** HTTP statuses (RFC 9110, RFC 6585) and what each means for the call. 404 is the model the request names, the one resource an embeddings call asks for: OpenAI's `NotFoundError` ("Requested resource does not exist", developers.openai.com/api/docs/guides/error-codes) and Ollama's embed handler (`model '%s' not found`, ollama/ollama server/routes.go), so it fails the whole call, never one input. */
const FAILURE_OF_STATUS: Readonly<Record<number, EmbeddingFailure>> = {
  400: EMBEDDING_FAILURE.rejected,
  401: EMBEDDING_FAILURE.unauthorized,
  403: EMBEDDING_FAILURE.unauthorized,
  404: EMBEDDING_FAILURE.modelUnavailable,
  413: EMBEDDING_FAILURE.rejected,
  422: EMBEDDING_FAILURE.rejected,
  429: EMBEDDING_FAILURE.rateLimited,
};

const NO_REDIRECT: NonNullable<RequestInit["redirect"]> = "error";

/** OpenAI's `encoding_format`: numbers, not base64. */
const FLOAT_ENCODING = "float";

function urlOf(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/u, "")}/${path}`;
}

function headersOf(config: OpenAICompatibleEmbeddingConfig): Headers {
  const headers = new Headers({ "content-type": "application/json" });
  if (config.apiKey !== null) {
    headers.set("authorization", `Bearer ${config.apiKey}`);
  }
  return headers;
}

function bodyOf(request: EmbeddingRequest): string {
  const body: Record<string, unknown> = {
    model: request.model,
    input: request.inputs,
    encoding_format: FLOAT_ENCODING,
  };
  if (request.dimensions !== null) body.dimensions = request.dimensions;
  return JSON.stringify(body);
}

/** The provider's error body is dropped unread: it can echo the input or name the key. */
function failureOfStatus(status: number): EmbeddingFailure {
  return FAILURE_OF_STATUS[status] ?? EMBEDDING_FAILURE.unavailable;
}

async function send(
  config: OpenAICompatibleEmbeddingConfig,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const signal = AbortSignal.timeout(config.timeoutMs);
  const call: RequestInit = {
    ...init,
    headers: headersOf(config),
    redirect: NO_REDIRECT,
    signal,
  };
  try {
    return await config.fetch(urlOf(config.baseUrl, path), call);
  } catch {
    throw new EmbeddingProviderError(EMBEDDING_FAILURE.unavailable);
  }
}

async function embed(
  config: OpenAICompatibleEmbeddingConfig,
  request: EmbeddingRequest,
): Promise<Embeddings> {
  if (!request.inputs.length) return { vectors: [] };
  const response = await send(config, "embeddings", {
    method: "POST",
    body: bodyOf(request),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new EmbeddingProviderError(failureOfStatus(response.status));
  }
  const answer = await answerJsonOf(response, answerByteBound(request));
  return embeddingsOfAnswer(answer, request);
}

/** The `POST <base>/embeddings` wire OpenAI, Ollama and most gateways share. No redirect is followed: the key never goes to a host the configuration did not name. */
export function createOpenAICompatibleEmbeddingProvider(
  config: OpenAICompatibleEmbeddingConfig,
): EmbeddingProvider {
  return { embed: (request) => embed(config, request) };
}
