/**
 * Fuzzer State Root Test
 *
 * Validates that our trie implementation produces the correct state root
 * from the fuzzer's Initialize message key-value pairs.
 *
 * Uses precomputed examples from:
 *   external/jam-conformance/fuzz-proto/examples/0.7.2/no_forks/
 */
import * as fs from "fs";
import * as path from "path";
import { describe, it, expect } from "@jest/globals";
import { buildTrieRoot } from "../../../state/trie/builder";
import { createMemTrieDB } from "../../../state/trie/mem_store";
import { toHex } from "../../../utils";

const EXAMPLES_DIR = path.join(
  __dirname,
  "../../../../external/jam-conformance/fuzz-proto/examples/0.7.2/no_forks"
);

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(h.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

describe("Fuzzer state root", () => {
  it("should produce correct initial state root from Initialize KVs", () => {
    // Load the fuzzer's Initialize message
    const initPath = path.join(EXAMPLES_DIR, "00000001_fuzzer_initialize.json");
    const init = JSON.parse(fs.readFileSync(initPath, "utf8"));
    const stateKVs = init.initialize.state;

    // Load the expected state root
    const rootPath = path.join(EXAMPLES_DIR, "00000001_target_state_root.json");
    const expectedRoot = JSON.parse(fs.readFileSync(rootPath, "utf8")).state_root;

    // Convert to [Uint8Array, Uint8Array][] pairs
    // Keys are 31 bytes from the wire but the trie builder uses 32-byte keys
    // (the 32nd byte is always 0 — makeStateKey returns Uint8Array(32))
    const kvs: [Uint8Array, Uint8Array][] = stateKVs.map((kv: any) => {
      const rawKey = hexToBytes(kv.key);
      const key32 = new Uint8Array(32);
      key32.set(rawKey);  // pad to 32 bytes with trailing zero
      return [key32, hexToBytes(kv.value)] as [Uint8Array, Uint8Array];
    });

    // Compute trie root
    const db = createMemTrieDB();
    const root = buildTrieRoot(db, kvs);
    const rootHex = toHex(root);

    expect(rootHex).toBe(expectedRoot);
  });
});
