/**
 * Use fuzz-reports traces to verify our trie builder.
 * Each trace has pre_state and post_state with keyvals + state_root.
 * Compute trie root from keyvals and compare with expected state_root.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from '@jest/globals';
import { buildTrieRoot } from '../../state/trie/builder';
import { createMemTrieDB } from '../../state/trie/mem_store';
import { toHex } from '../../utils';
import { hexStringToBytes } from '../../codecs/utils';

const TRACES_DIR = path.join(
  __dirname,
  '../../../external/jam-conformance/fuzz-reports/0.7.2/traces'
);

function computeRoot(kvs: [Uint8Array, Uint8Array][]): string {
  const kvs32 = kvs.map(([k, v]) => {
    const key32 = new Uint8Array(32);
    key32.set(k);
    return [key32, v] as [Uint8Array, Uint8Array];
  });
  const db = createMemTrieDB();
  return toHex(buildTrieRoot(db, kvs32));
}

describe('Trace trie verification', () => {
  // Pick a few trace files to verify
  const traceDirs = fs.readdirSync(TRACES_DIR).slice(0, 3);

  for (const traceDir of traceDirs) {
    const dirPath = path.join(TRACES_DIR, traceDir);
    const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.json')).slice(0, 2);

    for (const file of files) {
      it(`${traceDir}/${file}`, () => {
        const data = JSON.parse(fs.readFileSync(path.join(dirPath, file), 'utf8'));

        for (const stateName of ['pre_state', 'post_state']) {
          const stateData = data[stateName];
          const expectedRoot = stateData.state_root;
          const kvs: [Uint8Array, Uint8Array][] = stateData.keyvals.map((kv: any) => {
            const key = hexStringToBytes(kv.key);
            const value = hexStringToBytes(kv.value);
            return [key, value];
          });

          const actualRoot = computeRoot(kvs);
          const match = actualRoot === expectedRoot;
          if (!match) {
            console.log(`FAIL ${traceDir}/${file} ${stateName}: expected=${expectedRoot.slice(0,30)}... actual=${actualRoot.slice(0,30)}... entries=${kvs.length}`);
          }
          expect(actualRoot).toBe(expectedRoot);
        }
      });
    }
  }
});
