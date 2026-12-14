import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { migrate } from "../../scripts/migrate.ts";

const url = process.env.DATABASE_URL;

test("migrations apply and are idempotent", { skip: !url && "DATABASE_URL not set" }, async () => {
  await migrate(url as string);
  assert.deepEqual(await migrate(url as string), []);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const { rows } = await c.query(
      "SELECT string_to_array(extversion, '.')::int[] >= '{0,8,0}'::int[] AS ok FROM pg_extension WHERE extname = 'vector'",
    );
    assert.equal(rows[0]?.ok, true);
  } finally {
    await c.end();
  }
});
