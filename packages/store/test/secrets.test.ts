import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  decryptSecretEnvelope,
  encryptSecretEnvelope,
  maskSecretLast4,
  parseSecretsMasterKey,
  SecretsKeyError,
} from "../src/secrets.ts";

test("parseSecretsMasterKey accepts 32-byte hex, base64, or >=16-char passphrase", () => {
  assert.equal(parseSecretsMasterKey(undefined), null);
  assert.equal(parseSecretsMasterKey("   "), null);

  const hex = randomBytes(32).toString("hex");
  const fromHex = parseSecretsMasterKey(hex);
  assert.ok(fromHex && fromHex.length === 32);

  const b64 = randomBytes(32).toString("base64");
  const fromB64 = parseSecretsMasterKey(b64);
  assert.ok(fromB64 && fromB64.length === 32);

  const fromPass = parseSecretsMasterKey("a-very-strong-local-passphrase");
  assert.ok(fromPass && fromPass.length === 32);

  assert.throws(() => parseSecretsMasterKey("too-short"), SecretsKeyError);
});

test("AES-256-GCM envelope encryption round-trips, uses unique DEKs, and rejects tampering", () => {
  const key1 = randomBytes(32);
  const key2 = randomBytes(32);
  const plaintext = "sk-ant-api03-super-secret-value-9876";

  const env1 = encryptSecretEnvelope(plaintext, key1);
  const env2 = encryptSecretEnvelope(plaintext, key1);

  assert.equal(env1.last4, "9876");
  // Fresh DEK and IV each time -> distinct ciphertexts
  assert.notEqual(env1.encryptedValue.toString("hex"), env2.encryptedValue.toString("hex"));
  assert.notEqual(env1.wrappedDek.toString("hex"), env2.wrappedDek.toString("hex"));

  assert.equal(decryptSecretEnvelope(env1, key1), plaintext);
  assert.equal(decryptSecretEnvelope(env2, key1), plaintext);

  // Wrong master key fails auth tag verification
  assert.throws(() => decryptSecretEnvelope(env1, key2));

  // Tampered ciphertext fails auth tag verification
  const tampered = Buffer.from(env1.encryptedValue);
  tampered[0] = (tampered[0] ?? 0) ^ 0xff;
  assert.throws(() => decryptSecretEnvelope({ ...env1, encryptedValue: tampered }, key1));
});

test("maskSecretLast4 never reveals short secrets in full", () => {
  assert.equal(maskSecretLast4("abc"), "****");
  assert.equal(maskSecretLast4("1234567"), "****");
  assert.equal(maskSecretLast4("sk-12345678"), "5678");
});
