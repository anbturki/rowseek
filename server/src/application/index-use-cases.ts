import type { SearchSettingsDocument } from "../constants";
import type {
  SearchDocumentCount,
  SearchIndex,
  SearchIndexPageRequest,
  SearchIndexRecord,
} from "./search-index";
import { type SearchIndexInput, specOf } from "./search-index-definition";
import type { SearchEmbedders, SearchSourceTables } from "./search-ports";

export interface IndexUseCaseDeps {
  readonly engine: SearchIndex;
  readonly tables: SearchSourceTables;
  readonly embedders: SearchEmbedders;
  readonly settings: SearchSettingsDocument;
  /** Told when an index has a table to be filled from. */
  onBackfillDue(): void;
}

const NO_DOCUMENTS: SearchDocumentCount = { count: 0, isAtLeast: false };

function viewOf(record: SearchIndexRecord, documents: SearchDocumentCount) {
  return {
    id: record.id,
    name: record.name,
    status: record.status,
    language: record.language,
    source: record.source,
    fields: record.fields.map(({ name, weight }) => ({ column: name, weight })),
    filters: record.filters,
    vector: record.vector,
    backfilledRows: record.backfill.rows,
    documents,
    createdAt: record.createdAt.toISOString(),
  };
}

/** The admin key's calls: indexes made, listed, rebuilt and dropped. */
export function createIndexUseCases(deps: IndexUseCaseDeps) {
  const { engine, settings } = deps;

  async function viewsOf(records: readonly SearchIndexRecord[]) {
    const counts = await engine.countDocuments(records.map(({ id }) => id));
    return records.map((record) =>
      viewOf(record, counts.get(record.id) ?? NO_DOCUMENTS),
    );
  }

  return {
    async create(input: SearchIndexInput) {
      const table = await deps.tables.find(input.source);
      const spec = specOf(input, table, settings);
      await deps.embedders.embedderFor(spec);
      const record = await engine.createIndex(spec);
      deps.onBackfillDue();
      return viewOf(record, NO_DOCUMENTS);
    },

    async list(page: SearchIndexPageRequest) {
      const { data, nextCursor } = await engine.listIndexes(page);
      return { data: await viewsOf(data), nextCursor };
    },

    async get(reference: string) {
      const record = await engine.resolveIndex(reference);
      const counts = await engine.countDocuments([record.id]);
      const documents = counts.get(record.id) ?? NO_DOCUMENTS;
      const sync = await engine.syncState(record.id, settings.syncMaxAttempts);
      return { ...viewOf(record, documents), sync };
    },

    async rebuild(reference: string) {
      const { id } = await engine.resolveIndex(reference);
      const record = await engine.rebuildIndex(id);
      deps.onBackfillDue();
      return viewOf(record, NO_DOCUMENTS);
    },

    async remove(reference: string) {
      const { id } = await engine.resolveIndex(reference);
      await engine.dropIndex(id);
    },
  };
}

export type IndexUseCases = ReturnType<typeof createIndexUseCases>;
