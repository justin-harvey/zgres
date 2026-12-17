import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { jwtVerifierFromEnv, SupabaseJwtVerifier, signHs256Jwt } from "../src/jwt.ts";

const SECRET = "test-supabase-jwt-secret-at-least-32-chars";
const nowSec = () => Math.floor(Date.now() / 1000);

test("HS256: verifies valid Supabase JWT and extracts user + app_metadata tenant", async () => {
  const verifier = new SupabaseJwtVerifier({
    jwtSecret: SECRET,
    issuer: "https://demo.supabase.co/auth/v1",
    audience: "authenticated",
  });
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const token = signHs256Jwt(
    {
      sub: "user-alice-1",
      email: "Alice@Example.com",
      iss: "https://demo.supabase.co/auth/v1",
      aud: "authenticated",
      exp: nowSec() + 300,
      user_metadata: { full_name: "Alice Founder" },
      app_metadata: { zg_tenant_id: tenantId },
    },
    SECRET,
  );
  const user = await verifier.verifyToken(token);
  assert.deepEqual(user, {
    userId: "user-alice-1",
    email: "alice@example.com",
    displayName: "Alice Founder",
    appMetadataTenantId: tenantId,
  });
});

test("HS256: rejects expired, tampered, wrong-issuer, wrong-aud, and alg=none tokens", async () => {
  const verifier = new SupabaseJwtVerifier({
    jwtSecret: SECRET,
    issuer: "https://demo.supabase.co/auth/v1",
    audience: "authenticated",
  });

  const expired = signHs256Jwt(
    {
      sub: "u1",
      email: "a@b.co",
      iss: "https://demo.supabase.co/auth/v1",
      aud: "authenticated",
      exp: nowSec() - 30,
    },
    SECRET,
  );
  assert.equal(await verifier.verifyToken(expired), null);

  const wrongSecret = signHs256Jwt(
    {
      sub: "u1",
      email: "a@b.co",
      iss: "https://demo.supabase.co/auth/v1",
      aud: "authenticated",
      exp: nowSec() + 60,
    },
    "wrong-secret-000000000000000000000",
  );
  assert.equal(await verifier.verifyToken(wrongSecret), null);

  const wrongIss = signHs256Jwt(
    {
      sub: "u1",
      email: "a@b.co",
      iss: "https://other.example/auth/v1",
      aud: "authenticated",
      exp: nowSec() + 60,
    },
    SECRET,
  );
  assert.equal(await verifier.verifyToken(wrongIss), null);

  const wrongAud = signHs256Jwt(
    {
      sub: "u1",
      email: "a@b.co",
      iss: "https://demo.supabase.co/auth/v1",
      aud: "anon",
      exp: nowSec() + 60,
    },
    SECRET,
  );
  assert.equal(await verifier.verifyToken(wrongAud), null);

  const algNone = signHs256Jwt(
    {
      sub: "u1",
      email: "a@b.co",
      iss: "https://demo.supabase.co/auth/v1",
      aud: "authenticated",
      exp: nowSec() + 60,
    },
    SECRET,
    { alg: "none", typ: "JWT" },
  );
  assert.equal(await verifier.verifyToken(algNone), null);
});

test("ES256 via JWKS: verifies asymmetric Supabase JWT and refreshes on unknown kid", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  let fetches = 0;

  const verifier = new SupabaseJwtVerifier({
    jwksUrl: "https://demo.supabase.co/auth/v1/.well-known/jwks.json",
    fetchFn: async () => {
      fetches += 1;
      const keys = fetches === 1 ? [] : [{ ...jwk, kid: "k-es256-1", use: "sig", alg: "ES256" }];
      return new Response(JSON.stringify({ keys }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const header = Buffer.from(
    JSON.stringify({ alg: "ES256", typ: "JWT", kid: "k-es256-1" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub: "user-es-1", email: "es@example.com", exp: nowSec() + 300 }),
  ).toString("base64url");
  const sig = sign("sha256", Buffer.from(`${header}.${payload}`, "utf8"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");

  const user = await verifier.verifyToken(`${header}.${payload}.${sig}`);
  assert.deepEqual(user, {
    userId: "user-es-1",
    email: "es@example.com",
    displayName: null,
  });
  assert.equal(fetches, 2, "unknown kid triggers one JWKS refresh");
});

test("jwtVerifierFromEnv returns null when unset and builds verifier from env vars", () => {
  assert.equal(jwtVerifierFromEnv({}), null);
  const v = jwtVerifierFromEnv({
    ZG_SUPABASE_URL: "https://abc.supabase.co/",
    ZG_SUPABASE_JWT_SECRET: SECRET,
  });
  assert.ok(v?.configured);
});
