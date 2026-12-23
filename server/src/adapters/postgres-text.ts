/** Statements that make or name objects take no bound parameters, so a name goes into the text with its quotes doubled (PostgreSQL docs, 4.1.1). */
export function quotedIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** A backslash is refused, so the literal reads the same whatever `standard_conforming_strings` is. */
export function quotedLiteral(text: string): string {
  if (text.includes("\\")) {
    throw new Error("refusing a literal with a backslash");
  }
  return `'${text.replaceAll("'", "''")}'`;
}

/** The SQLSTATE a `pg` error carries. */
export function sqlStateOf(error: unknown): string | undefined {
  const hasCode =
    typeof error === "object" && error !== null && "code" in error;
  return hasCode ? String(error.code) : undefined;
}
