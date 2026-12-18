/**
 * RFC 9162 Merkle Tree Hash, inclusion proofs, and consistency proofs
 * for governance_audit_log checkpoints (ADR-0001 D12, M8).
 *
 * Domain separation per RFC 9162 §2.1:
 *   - Empty tree:    SHA-256("")
 *   - Leaf hash:     SHA-256(0x00 || leaf_data)
 *   - Interior node: SHA-256(0x01 || left || right)
 *
 * A plain hash chain cannot detect a truncate-and-rechain attack by a
 * privileged database operator. Publishing or anchoring periodic RFC 9162
 * Merkle checkpoints lets any verifier prove both inclusion of a specific
 * audit row and append-only consistency between checkpoints.
 */
import { createHash } from "node:crypto";

const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const EMPTY_ROOT = createHash("sha256").digest();

/** SHA-256(0x00 || data) */
export function merkleLeafHash(data: Buffer | Uint8Array): Buffer {
  return createHash("sha256").update(LEAF_PREFIX).update(data).digest();
}

/** SHA-256(0x01 || left || right) */
export function merkleNodeHash(left: Buffer | Uint8Array, right: Buffer | Uint8Array): Buffer {
  return createHash("sha256").update(NODE_PREFIX).update(left).update(right).digest();
}

/** Largest power of 2 strictly less than n (n >= 2). */
export function largestPowerOfTwoLessThan(n: number): number {
  if (n < 2) throw new RangeError(`largestPowerOfTwoLessThan requires n >= 2, got ${n}`);
  let k = 1;
  while (k << 1 < n) k <<= 1;
  return k;
}

/**
 * RFC 9162 Merkle Tree Hash over raw leaf payloads.
 * Uses the iterative binary-carry stack (O(n) time, O(log n) space),
 * identical to recursive MTH(D[0:n]).
 */
export function merkleRoot(leaves: readonly (Buffer | Uint8Array)[]): Buffer {
  if (leaves.length === 0) return Buffer.from(EMPTY_ROOT);
  const stack: Array<{ level: number; hash: Buffer }> = [];
  for (const leaf of leaves) {
    let cur = merkleLeafHash(leaf);
    let level = 0;
    while (stack.length > 0 && stack[stack.length - 1]?.level === level) {
      const left = stack.pop()!;
      cur = merkleNodeHash(left.hash, cur);
      level++;
    }
    stack.push({ level, hash: cur });
  }
  while (stack.length > 1) {
    const right = stack.pop()!;
    const left = stack.pop()!;
    stack.push({ level: 0, hash: merkleNodeHash(left.hash, right.hash) });
  }
  return stack[0]!.hash;
}

/**
 * Generates an RFC 9162 §2.1.1 audit inclusion path for leaf at `index`
 * (0-based) in `leaves`.
 */
export function merkleInclusionProof(
  leaves: readonly (Buffer | Uint8Array)[],
  index: number,
): Buffer[] {
  const n = leaves.length;
  if (!Number.isInteger(index) || index < 0 || index >= n) {
    throw new RangeError(`leaf index ${index} out of range [0, ${n})`);
  }
  if (n === 1) return [];
  const k = largestPowerOfTwoLessThan(n);
  if (index < k) {
    return [...merkleInclusionProof(leaves.slice(0, k), index), merkleRoot(leaves.slice(k))];
  }
  return [...merkleInclusionProof(leaves.slice(k), index - k), merkleRoot(leaves.slice(0, k))];
}

/**
 * Verifies an RFC 9162 inclusion proof for `leaf` at `index` in a tree of
 * size `treeSize` against `expectedRoot`.
 */
export function verifyInclusionProof(
  leaf: Buffer | Uint8Array,
  index: number,
  treeSize: number,
  proof: readonly (Buffer | Uint8Array)[],
  expectedRoot: Buffer | Uint8Array,
): boolean {
  if (!Number.isInteger(index) || !Number.isInteger(treeSize) || index < 0 || index >= treeSize) {
    return false;
  }
  let fn = index;
  let sn = treeSize - 1;
  let r = merkleLeafHash(leaf);

  for (const p of proof) {
    if (sn === 0) return false;
    if ((fn & 1) === 1 || fn === sn) {
      r = merkleNodeHash(p, r);
      while ((fn & 1) === 0 && fn !== 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else {
      r = merkleNodeHash(r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && Buffer.compare(r, Buffer.from(expectedRoot)) === 0;
}

function subproof(
  m: number,
  leaves: readonly (Buffer | Uint8Array)[],
  completeSubtree: boolean,
): Buffer[] {
  const n = leaves.length;
  if (m === n) {
    return completeSubtree ? [] : [merkleRoot(leaves)];
  }
  const k = largestPowerOfTwoLessThan(n);
  if (m <= k) {
    return [...subproof(m, leaves.slice(0, k), completeSubtree), merkleRoot(leaves.slice(k))];
  }
  return [...subproof(m - k, leaves.slice(k), false), merkleRoot(leaves.slice(0, k))];
}

/**
 * Generates an RFC 9162 §2.1.2 consistency proof showing that the first
 * `firstSize` leaves form an append-only prefix of `leaves`.
 */
export function merkleConsistencyProof(
  leaves: readonly (Buffer | Uint8Array)[],
  firstSize: number,
): Buffer[] {
  const secondSize = leaves.length;
  if (!Number.isInteger(firstSize) || firstSize < 1 || firstSize > secondSize || secondSize < 1) {
    throw new RangeError(
      `consistency proof requires 1 <= firstSize <= leaves.length (got ${firstSize}, ${secondSize})`,
    );
  }
  if (firstSize === secondSize) return [];
  return subproof(firstSize, leaves, true);
}

/**
 * Verifies an RFC 9162 §2.1.2 consistency proof between an older tree
 * `(firstSize, firstRoot)` and a newer tree `(secondSize, secondRoot)`.
 */
export function verifyConsistencyProof(
  firstSize: number,
  secondSize: number,
  firstRoot: Buffer | Uint8Array,
  secondRoot: Buffer | Uint8Array,
  proof: readonly (Buffer | Uint8Array)[],
): boolean {
  if (
    !Number.isInteger(firstSize) ||
    !Number.isInteger(secondSize) ||
    firstSize < 1 ||
    firstSize > secondSize
  ) {
    return false;
  }
  if (firstSize === secondSize) {
    return (
      proof.length === 0 && Buffer.compare(Buffer.from(firstRoot), Buffer.from(secondRoot)) === 0
    );
  }
  if (proof.length === 0) return false;

  const isPowerOfTwo = (x: number) => x > 0 && (x & (x - 1)) === 0;
  const nodes: Buffer[] = isPowerOfTwo(firstSize)
    ? [Buffer.from(firstRoot), ...proof.map((p) => Buffer.from(p))]
    : proof.map((p) => Buffer.from(p));

  let fn = firstSize - 1;
  let sn = secondSize - 1;
  while ((fn & 1) === 1) {
    fn >>= 1;
    sn >>= 1;
  }

  let fr = nodes[0]!;
  let sr = nodes[0]!;

  for (let i = 1; i < nodes.length; i++) {
    const c = nodes[i]!;
    if (sn === 0) return false;
    if ((fn & 1) === 1 || fn === sn) {
      fr = merkleNodeHash(c, fr);
      sr = merkleNodeHash(c, sr);
      while ((fn & 1) === 0 && fn !== 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else {
      sr = merkleNodeHash(sr, c);
    }
    fn >>= 1;
    sn >>= 1;
  }

  return (
    sn === 0 &&
    Buffer.compare(fr, Buffer.from(firstRoot)) === 0 &&
    Buffer.compare(sr, Buffer.from(secondRoot)) === 0
  );
}
