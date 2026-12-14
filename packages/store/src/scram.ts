/**
 * SCRAM-SHA-256 password verifiers (RFC 5802 / RFC 7677, the format Postgres
 * stores in pg_authid). Computing the verifier on the client means a new
 * agent password never reaches the server, its logs or pg_stat_statements
 * in plain text (zg_provision_teacher_agent accepts only a verifier).
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

export function scramSha256Verifier(password: string, iterations = 4096): string {
  if (!/^[\x21-\x7e]{16,}$/.test(password))
    throw new Error("use a printable ASCII password of 16+ characters (no SASLprep here)");
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  const b64 = (b: Buffer) => b.toString("base64");
  return `SCRAM-SHA-256$${iterations}:${b64(salt)}$${b64(storedKey)}:${b64(serverKey)}`;
}

/** A random password for a teacher agent login. */
export const newAgentPassword = () => randomBytes(24).toString("base64url");
