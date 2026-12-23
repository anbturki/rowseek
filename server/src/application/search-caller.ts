/** Who a query's rows are read back as: `role` is a Postgres role, or `null` for the admin key, which reads as the source table's owner. */
export interface SearchCaller {
  readonly role: string | null;
  /** The verified token's claims, `null` without a token. */
  readonly claims: Readonly<Record<string, unknown>> | null;
}

export const ADMIN_CALLER: SearchCaller = { role: null, claims: null };

export function subjectOf({ claims }: SearchCaller): string | null {
  const subject = claims?.sub;
  return typeof subject === "string" ? subject : null;
}

/** What `request.jwt.claims` holds while a policy runs: the token's claims, with the role the server chose in place of any the token named. */
export function policyClaimsOf(caller: SearchCaller): Record<string, unknown> {
  if (caller.role === null) return {};
  return { ...caller.claims, role: caller.role };
}

/** Finds who sent a request, or refuses it: `unauthorized`, `token_invalid`, or `unavailable` when the key set cannot be read. */
export interface SearchCallers {
  callerOf(authorization: string | null, now: Date): Promise<SearchCaller>;
}
