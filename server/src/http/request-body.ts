import type { z } from "zod";
import { AppError } from "../errors";

/** The body read as JSON and checked whole; anything else is refused at its first issue's JSON Pointer (RFC 6901). */
export async function bodyOf<Schema extends z.ZodType>(
  request: Request,
  schema: Schema,
): Promise<z.infer<Schema>> {
  const json: unknown = await request.json().catch(() => undefined);
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  const path = parsed.error.issues[0]?.path.join("/") ?? "";
  throw new AppError("unprocessable", { extensions: { pointer: `#/${path}` } });
}
