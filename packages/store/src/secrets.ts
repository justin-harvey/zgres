/**
 * Encrypted per-tenant secret storage (CC-2, ADR-0005 D2).
 *
 * Self-hosted mode uses AES-256-GCM envelope encryption: each secret gets a
 * fresh 256-bit data encryption key (DEK) wrapped by the server master key
 * (`ZG_SECRETS_KEY`). Every create, rotate, and delete is audited on the
 * governance hash chain by `trg_audit_tenant_secrets` (metadata only).
 *
 * Plaintext values are write-only from the UI/API: list operations return
 * metadata and `last4` only; decryption happens exclusively at call time.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Db } from "./tx.ts";

export const SECRET_PROVIDERS = [
  "anthropic",
  "openai",
  "mistral",
  "gemini",
  "openrouter",
  "local",
  "custom",
] as const;
export type SecretProvider = (typeof SECRET_PROVIDERS)[number];

export const SECRET_STORAGE_KINDS = ["envelope", "vault", "env_ref"] as const;
export type SecretStorageKind = (typeof SECRET_STORAGE_KINDS)[number];

export interface TenantSecretMeta {
  id: string;
  tenant_id: string;
  name: string;
  provider: SecretProvider;
  storage_kind: SecretStorageKind;
  env_var_name: string | null;
  last4: string;
  key_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface SecretEnvelope {
  encryptedValue: Buffer;
  wrappedDek: Buffer;
  iv: Buffer;
  dekIv: Buffer;
  last4: string;
}

export class SecretsKeyError extends Error {
  override name = "SecretsKeyError";
}

const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const DEK_BYTES = 32;

/**
 * Parses `ZG_SECRETS_KEY` into a 32-byte AES-256 master key.
 * Accepts 64-char hex, 44-char base64 (32 decoded bytes), or any passphrase
 * of at least 16 characters (derived via SHA-256). Returns null when unset.
 */
export function parseSecretsMasterKey(raw?: string | null): Buffer | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  if (/^[A-Za-z0-9+/]{43}=?$/.test(trimmed) || /^[A-Za-z0-9+/]{44}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === DEK_BYTES) return decoded;
  }
  if (trimmed.length < 16) {
    throw new SecretsKeyError(
      "ZG_SECRETS_KEY must be at least 16 characters (or 32-byte hex/base64)",
    );
  }
  return createHash("sha256").update(trimmed, "utf8").digest();
}

export function maskSecretLast4(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length < 8) return "****";
  return trimmed.slice(-4);
}

/**
 * Encrypts a plaintext secret using AES-256-GCM envelope encryption with a
 * freshly generated per-row DEK wrapped by `masterKey`.
 */
export function encryptSecretEnvelope(plaintext: string, masterKey: Buffer): SecretEnvelope {
  if (masterKey.length !== DEK_BYTES) {
    throw new SecretsKeyError("master key must be 32 bytes");
  }
  const dek = randomBytes(DEK_BYTES);
  const iv = randomBytes(GCM_IV_BYTES);
  const dekIv = randomBytes(GCM_IV_BYTES);

  const dataCipher = createCipheriv("aes-256-gcm", dek, iv);
  const encryptedData = Buffer.concat([
    dataCipher.update(plaintext, "utf8"),
    dataCipher.final(),
    dataCipher.getAuthTag(),
  ]);

  const wrapCipher = createCipheriv("aes-256-gcm", masterKey, dekIv);
  const wrappedDek = Buffer.concat([
    wrapCipher.update(dek),
    wrapCipher.final(),
    wrapCipher.getAuthTag(),
  ]);

  dek.fill(0);
  return {
    encryptedValue: encryptedData,
    wrappedDek,
    iv,
    dekIv,
    last4: maskSecretLast4(plaintext),
  };
}

/**
 * Decrypts a stored AES-256-GCM envelope using `masterKey`. Throws on key
 * mismatch or ciphertext/tag tampering.
 */
export function decryptSecretEnvelope(
  envelope: Pick<SecretEnvelope, "encryptedValue" | "wrappedDek" | "iv" | "dekIv">,
  masterKey: Buffer,
): string {
  if (masterKey.length !== DEK_BYTES) {
    throw new SecretsKeyError("master key must be 32 bytes");
  }
  if (
    envelope.wrappedDek.length <= GCM_TAG_BYTES ||
    envelope.encryptedValue.length < GCM_TAG_BYTES
  ) {
    throw new SecretsKeyError("corrupt secret envelope");
  }

  const wrappedCt = envelope.wrappedDek.subarray(0, envelope.wrappedDek.length - GCM_TAG_BYTES);
  const wrappedTag = envelope.wrappedDek.subarray(envelope.wrappedDek.length - GCM_TAG_BYTES);
  const unwrap = createDecipheriv("aes-256-gcm", masterKey, envelope.dekIv);
  unwrap.setAuthTag(wrappedTag);
  const dek = Buffer.concat([unwrap.update(wrappedCt), unwrap.final()]);

  try {
    const dataCt = envelope.encryptedValue.subarray(
      0,
      envelope.encryptedValue.length - GCM_TAG_BYTES,
    );
    const dataTag = envelope.encryptedValue.subarray(
      envelope.encryptedValue.length - GCM_TAG_BYTES,
    );
    const decipher = createDecipheriv("aes-256-gcm", dek, envelope.iv);
    decipher.setAuthTag(dataTag);
    return Buffer.concat([decipher.update(dataCt), decipher.final()]).toString("utf8");
  } finally {
    dek.fill(0);
  }
}

export interface UpsertTenantSecretInput {
  tenantId: string;
  name: string;
  provider?: SecretProvider;
  /** Plaintext secret to encrypt (envelope mode). Mutually exclusive with envVarName. */
  value?: string;
  /** Operator env-var fallback name (env_ref mode). */
  envVarName?: string;
}

export async function upsertTenantSecret(
  db: Db,
  input: UpsertTenantSecretInput,
  masterKey: Buffer | null,
): Promise<TenantSecretMeta> {
  const provider: SecretProvider = input.provider ?? "custom";
  if (input.envVarName) {
    const envVar = input.envVarName.trim();
    const { rows } = await db.query<TenantSecretMeta>(
      `INSERT INTO tenant_secrets (
         tenant_id, name, provider, storage_kind,
         encrypted_value, wrapped_dek, iv, dek_iv,
         env_var_name, last4
       )
       VALUES ($1, $2, $3, 'env_ref', NULL, NULL, NULL, NULL, $4, 'env')
       ON CONFLICT (tenant_id, name) DO UPDATE SET
         provider = EXCLUDED.provider,
         storage_kind = 'env_ref',
         encrypted_value = NULL,
         wrapped_dek = NULL,
         iv = NULL,
         dek_iv = NULL,
         vault_secret_id = NULL,
         env_var_name = EXCLUDED.env_var_name,
         last4 = 'env',
         key_version = tenant_secrets.key_version + 1
       RETURNING id, tenant_id, name, provider, storage_kind, env_var_name,
                 last4, key_version, created_by, updated_by,
                 created_at::text AS created_at, updated_at::text AS updated_at`,
      [input.tenantId, input.name, provider, envVar],
    );
    const row = rows[0];
    if (!row) throw new Error("failed to save env_ref secret");
    return row;
  }

  if (!input.value || !input.value.trim()) {
    throw new SecretsKeyError("secret value is required");
  }
  if (!masterKey) {
    throw new SecretsKeyError("ZG_SECRETS_KEY is not configured on this server");
  }
  const env = encryptSecretEnvelope(input.value, masterKey);
  const { rows } = await db.query<TenantSecretMeta>(
    `INSERT INTO tenant_secrets (
       tenant_id, name, provider, storage_kind,
       encrypted_value, wrapped_dek, iv, dek_iv,
       env_var_name, last4
     )
     VALUES ($1, $2, $3, 'envelope', $4, $5, $6, $7, NULL, $8)
     ON CONFLICT (tenant_id, name) DO UPDATE SET
       provider = EXCLUDED.provider,
       storage_kind = 'envelope',
       encrypted_value = EXCLUDED.encrypted_value,
       wrapped_dek = EXCLUDED.wrapped_dek,
       iv = EXCLUDED.iv,
       dek_iv = EXCLUDED.dek_iv,
       vault_secret_id = NULL,
       env_var_name = NULL,
       last4 = EXCLUDED.last4,
       key_version = tenant_secrets.key_version + 1
     RETURNING id, tenant_id, name, provider, storage_kind, env_var_name,
               last4, key_version, created_by, updated_by,
               created_at::text AS created_at, updated_at::text AS updated_at`,
    [
      input.tenantId,
      input.name,
      provider,
      env.encryptedValue,
      env.wrappedDek,
      env.iv,
      env.dekIv,
      env.last4,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("failed to save encrypted secret");
  return row;
}

export async function listTenantSecrets(db: Db): Promise<TenantSecretMeta[]> {
  const { rows } = await db.query<TenantSecretMeta>(
    `SELECT id, tenant_id, name, provider, storage_kind, env_var_name,
            last4, key_version, created_by, updated_by,
            created_at::text AS created_at, updated_at::text AS updated_at
     FROM tenant_secrets
     ORDER BY name ASC`,
  );
  return rows;
}

export async function deleteTenantSecret(db: Db, name: string): Promise<boolean> {
  const { rowCount } = await db.query("DELETE FROM tenant_secrets WHERE name = $1", [name]);
  return (rowCount ?? 0) > 0;
}

interface SecretCipherRow {
  storage_kind: SecretStorageKind;
  encrypted_value: Buffer | null;
  wrapped_dek: Buffer | null;
  iv: Buffer | null;
  dek_iv: Buffer | null;
  env_var_name: string | null;
}

/**
 * Resolves a tenant secret at call time. Never returns or logs plaintext to callers
 * outside the outbound model client.
 */
export async function resolveTenantSecret(
  db: Db,
  name: string,
  masterKey: Buffer | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const { rows } = await db.query<SecretCipherRow>(
    `SELECT storage_kind, encrypted_value, wrapped_dek, iv, dek_iv, env_var_name
     FROM tenant_secrets
     WHERE name = $1`,
    [name],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.storage_kind === "env_ref") {
    return row.env_var_name ? env[row.env_var_name]?.trim() || null : null;
  }
  if (row.storage_kind === "envelope") {
    if (!masterKey || !row.encrypted_value || !row.wrapped_dek || !row.iv || !row.dek_iv) {
      return null;
    }
    return decryptSecretEnvelope(
      {
        encryptedValue: row.encrypted_value,
        wrappedDek: row.wrapped_dek,
        iv: row.iv,
        dekIv: row.dek_iv,
      },
      masterKey,
    );
  }
  return null;
}

/**
 * Reports whether an escalation credential resolves ("found" / "missing") without
 * decrypting or exposing the secret value (ADR-0004 D2).
 */
export async function checkCredentialStatus(
  db: Db,
  opts: {
    secretName?: string | null;
    credentialRef?: string | null;
    masterKey?: Buffer | null;
    env?: NodeJS.ProcessEnv;
  },
): Promise<"found" | "missing"> {
  const env = opts.env ?? process.env;
  if (opts.secretName) {
    const { rows } = await db.query<{
      storage_kind: SecretStorageKind;
      env_var_name: string | null;
    }>(`SELECT storage_kind, env_var_name FROM tenant_secrets WHERE name = $1`, [opts.secretName]);
    const row = rows[0];
    if (row) {
      if (row.storage_kind === "envelope") return opts.masterKey ? "found" : "missing";
      if (row.storage_kind === "env_ref") {
        return row.env_var_name && env[row.env_var_name]?.trim() ? "found" : "missing";
      }
      if (row.storage_kind === "vault") return "found";
    }
  }
  if (opts.credentialRef) {
    return env[opts.credentialRef]?.trim() ? "found" : "missing";
  }
  return "missing";
}
