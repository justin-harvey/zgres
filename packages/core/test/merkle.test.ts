import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  merkleConsistencyProof,
  merkleInclusionProof,
  merkleLeafHash,
  merkleNodeHash,
  merkleRoot,
  verifyConsistencyProof,
  verifyInclusionProof,
} from "../src/merkle.ts";

const makeLeaves = (n: number) =>
  Array.from({ length: n }, (_, i) => createHash("sha256").update(`audit-row-${i}`).digest());

test("merkleRoot matches RFC 9162 domain-separated definitions for small trees", () => {
  const empty = merkleRoot([]);
  assert.deepEqual(empty, createHash("sha256").digest());

  const [a, b, c] = makeLeaves(3) as [Buffer, Buffer, Buffer];
  assert.deepEqual(merkleRoot([a]), merkleLeafHash(a));
  assert.deepEqual(merkleRoot([a, b]), merkleNodeHash(merkleLeafHash(a), merkleLeafHash(b)));
  assert.deepEqual(
    merkleRoot([a, b, c]),
    merkleNodeHash(merkleNodeHash(merkleLeafHash(a), merkleLeafHash(b)), merkleLeafHash(c)),
  );
});

test("inclusion proofs verify for every index across tree sizes 1..17 and reject tampering", () => {
  for (let n = 1; n <= 17; n++) {
    const leaves = makeLeaves(n);
    const root = merkleRoot(leaves);
    for (let i = 0; i < n; i++) {
      const proof = merkleInclusionProof(leaves, i);
      assert.equal(verifyInclusionProof(leaves[i]!, i, n, proof, root), true);
      // Tampered leaf fails
      const badLeaf = Buffer.from(leaves[i]!);
      badLeaf[0] = (badLeaf[0]! ^ 0xff) & 0xff;
      assert.equal(verifyInclusionProof(badLeaf, i, n, proof, root), false);
      // Wrong index fails (when n > 1)
      if (n > 1) {
        assert.equal(verifyInclusionProof(leaves[i]!, (i + 1) % n, n, proof, root), false);
      }
    }
  }
});

test("consistency proofs verify for all (firstSize, secondSize) pairs and detect truncate-and-rechain", () => {
  const maxN = 16;
  const allLeaves = makeLeaves(maxN);
  for (let m = 1; m <= maxN; m++) {
    const firstRoot = merkleRoot(allLeaves.slice(0, m));
    for (let n = m; n <= maxN; n++) {
      const subset = allLeaves.slice(0, n);
      const secondRoot = merkleRoot(subset);
      const proof = merkleConsistencyProof(subset, m);
      assert.equal(
        verifyConsistencyProof(m, n, firstRoot, secondRoot, proof),
        true,
        `expected valid consistency proof for (${m}, ${n})`,
      );
    }
  }

  // Simulate truncate-and-rechain: rewrite leaf 0 in a 10-leaf tree
  const honest8 = allLeaves.slice(0, 8);
  const oldRoot = merkleRoot(honest8);
  const forged10 = allLeaves.slice(0, 10).map((b) => Buffer.from(b));
  forged10[0]![0] = (forged10[0]![0]! ^ 0x01) & 0xff;
  const forgedRoot = merkleRoot(forged10);
  const forgedProof = merkleConsistencyProof(forged10, 8);
  assert.equal(verifyConsistencyProof(8, 10, oldRoot, forgedRoot, forgedProof), false);
});
