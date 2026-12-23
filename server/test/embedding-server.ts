const DIMENSIONS = 384;
const SEA_WORDS = /harbour|dock|ship/i;

/** Two topics, one axis each: enough to tell a match by meaning from one by word. */
function vectorOf(text: string): readonly number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  vector[SEA_WORDS.test(text) ? 0 : 1] = 1;
  return vector;
}

/** Answers `POST /embeddings` as a local model server does; nothing leaves this machine. */
export function startEmbeddingServer() {
  const embedded: string[] = [];
  const beforeAnswers = new Map<string, () => Promise<void>>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const { input, model } = (await request.json()) as {
        readonly input: readonly string[];
        readonly model: string;
      };
      embedded.push(...input);
      for (const text of input) await beforeAnswers.get(text)?.();
      const data = input.map((text, index) => ({
        object: "embedding",
        index,
        embedding: vectorOf(text),
      }));
      const usage = { prompt_tokens: 0, total_tokens: 0 };
      return Response.json({ object: "list", data, model, usage });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    /** Every text it was asked to embed. */
    embedded,
    /** Runs `work` when `text` arrives, before it is answered. */
    beforeAnswer(text: string, work: () => Promise<void>): void {
      beforeAnswers.set(text, work);
    },
    close: () => server.stop(true),
  };
}
