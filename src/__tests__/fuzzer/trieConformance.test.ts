/**
 * Verify our trie builder against the official jam-test-vectors trie tests.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from '@jest/globals';
import { buildTrieRoot } from '../../state/trie/builder';
import { createMemTrieDB } from '../../state/trie/mem_store';
import { toHex } from '../../utils';
import { hexStringToBytes } from '../../codecs/utils';

const TRIE_FILE = path.join(__dirname, '../../../external/jam-test-vectors/trie/trie.json');

describe('Trie conformance tests', () => {
  const tests = JSON.parse(fs.readFileSync(TRIE_FILE, 'utf8'));

  for (let i = 0; i < tests.length; i++) {
    it(`test ${i}: ${Object.keys(tests[i].input).length} entries`, () => {
      const { input, output } = tests[i];
      const expectedRoot = '0x' + output;

      // Convert input map to KV pairs
      const kvs: [Uint8Array, Uint8Array][] = [];
      for (const [keyHex, valueHex] of Object.entries(input)) {
        const key = hexStringToBytes(keyHex);
        const value = hexStringToBytes(valueHex as string);
        // Keys in the test vectors are 32 bytes
        const key32 = new Uint8Array(32);
        key32.set(key);
        kvs.push([key32, value]);
      }

      const db = createMemTrieDB();
      const root = toHex(buildTrieRoot(db, kvs));

      if (root !== expectedRoot) {
        console.log(`FAIL test ${i}: expected=${expectedRoot.slice(0,20)}... got=${root.slice(0,20)}...`);
      }
      expect(root).toBe(expectedRoot);
    });
  }
});
