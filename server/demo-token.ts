import { SignJWT } from "jose";

const subject = process.argv[2] ?? "alice";
const secret = new TextEncoder().encode(process.env.SEARCH_JWT_SECRET);
const token = await new SignJWT({ role: "authenticated" })
  .setProtectedHeader({ alg: "HS256" })
  .setSubject(subject)
  .setIssuedAt()
  .setExpirationTime("1h")
  .sign(secret);
process.stdout.write(token);
