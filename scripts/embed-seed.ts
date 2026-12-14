/**
 * Fills missing embeddings for the constitution (system tenant). Runs as an
 * admin: the connecting role must be a superuser or a zg_admin member that is
 * not also in zg_api / zg_worker. ADR-0001 D13 allows the one-time fill on
 * Tier 0 notes. Env: DATABASE_URL, ZG_EMBED_URL (unset = stub), ZG_DB_ROLE.
 */
import { SYSTEM_TENANT_ID } from "@zgres/core";
import { embedderFromEnv } from "@zgres/llm";
import { fillMissingEmbeddings, poolTx } from "@zgres/store";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const pool = new pg.Pool({ connectionString: url, max: 2 });
// A one-off batch job: allow slow CPU inference unless the caller set a timeout.
const embedder = embedderFromEnv({ ZG_EMBED_TIMEOUT_MS: "120000", ...process.env });
try {
  const n = await fillMissingEmbeddings(
    { tx: poolTx(pool), embedder },
    {
      tenant: SYSTEM_TENANT_ID,
      actor: "zg-embed-seed",
      role: process.env.ZG_DB_ROLE || undefined,
      adminOverride: true,
    },
  );
  console.log(`embedded ${n} constitution note(s) with ${embedder.model}`);
} finally {
  await pool.end();
}
