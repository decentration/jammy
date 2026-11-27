import { keccak_256 } from "js-sha3";

/** computeBinaryMerkleRoot GP C.2/C.3
 * input: array of 36-byte values [E4(serviceId) || accumulationOutput32]
 * Returns 32-byte root hash.
 */
function computeBinaryMerkleRoot(input: Uint8Array[]): Uint8Array {
  if (input.length === 0) {
    return new Uint8Array(32);
  }
  if (input.length === 1) {
    return new Uint8Array(keccak_256.arrayBuffer(input[0]));
  }

  function merkleRecurse(items: Uint8Array[]): Uint8Array {
    if (items.length === 0) return new Uint8Array(32);
    if (items.length === 1) return items[0];
    const mid = Math.ceil(items.length / 2);
    const left = merkleRecurse(items.slice(0, mid));
    const right = merkleRecurse(items.slice(mid));
    const nodePrefix = new Uint8Array([110, 111, 100, 101]); // "node"
    const combined = new Uint8Array(4 + left.length + right.length);
    combined.set(nodePrefix, 0);
    combined.set(left, 4);
    combined.set(right, 4 + left.length);
    return new Uint8Array(keccak_256.arrayBuffer(combined));
  }

  return merkleRecurse(input);
}

/** Compute accumulate STF output `ok` from the collected accumulation-output pairings.
 * Per GP 12.15: ok = binary merkle root of sorted [(E4(sid) || root32)].
 * Takes θ pairs (GP 12.17 B) — a service may appear more than once (one pair per ∆1 invocation).
 */
export function computeAccumulateOk(yieldedPairs: [number, Uint8Array][]): Uint8Array {
  if (yieldedPairs.length === 0) {
    return new Uint8Array(32);
  }

  // Sort by serviceId (stable: same-service pairs keep their canonical order) and build input array
  const sorted = [...yieldedPairs].sort(([a], [b]) => a - b);
  const inputs = sorted.map(([sid, root]) => {
    const item = new Uint8Array(4 + 32);
    item[0] = sid & 0xff;
    item[1] = (sid >> 8) & 0xff;
    item[2] = (sid >> 16) & 0xff;
    item[3] = (sid >> 24) & 0xff;
    item.set(root, 4);
    return item;
  });

  return computeBinaryMerkleRoot(inputs);
}