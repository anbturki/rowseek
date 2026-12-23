export type Fields = Readonly<Record<string, unknown>>;

export function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPage(value: unknown): value is {
  readonly data: readonly unknown[];
  readonly nextCursor: string | null;
} {
  if (!isFields(value) || !Array.isArray(value.data)) return false;
  return value.nextCursor === null || typeof value.nextCursor === "string";
}
