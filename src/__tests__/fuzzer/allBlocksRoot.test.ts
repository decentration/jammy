/**
 * Verify state root at EVERY block boundary (2-9).
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it } from '@jest/globals';
import {
  decodeMessage,
  TAG_INITIALIZE,
  TAG_IMPORT_BLOCK,
  TAG_STATE_ROOT,
} from '../../fuzzer/protocol';
import { deserializeState } from '../../state/serialization/deserialize';
import { serializeState } from '../../state/serialization/chapters';
import { stateToBlockState, blockStateToState, blockToBlockInput } from '../../fuzzer/stateConvert';
import { applyBlockStf } from '../../stf/applyBlockStf';
import { buildTrieRoot } from '../../state/trie/builder';
import { createMemTrieDB } from '../../state/trie/mem_store';
import { toHex } from '../../utils';

const EXAMPLES_DIR = path.join(
  __dirname,
  '../../../external/jam-conformance/fuzz-proto/examples/0.7.2/no_forks'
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

describe('All blocks root verification', () => {
  it('checks every block root', async () => {
    const D = (msg: string) => console.log(`ABR ${msg}`);

    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;
    let state = deserializeState(initMsg.initialize.state);

    // Check init root
    {
      const kvs = serializeState(state);
      const root = computeRoot(kvs);
      D(`Init: entries=${kvs.length} root=${root.slice(0,16)}`);
    }

    for (let blockNum = 2; blockNum <= 9; blockNum++) {
      const blockFile = `${String(blockNum).padStart(8, '0')}_fuzzer_import_block.bin`;
      const rootFile = `${String(blockNum).padStart(8, '0')}_target_state_root.bin`;

      if (!fs.existsSync(path.join(EXAMPLES_DIR, blockFile))) {
        D(`Block ${blockNum}: MISSING`);
        break;
      }

      const bin = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, blockFile)));
      const msg = decodeMessage(bin);
      if (msg.tag !== TAG_IMPORT_BLOCK) break;

      const bs = stateToBlockState(state);
      const bi = blockToBlockInput(msg.block);
      const r = await applyBlockStf(bs, bi);
      state = blockStateToState(r.postState, state);

      const kvs = serializeState(state);
      const actual = computeRoot(kvs);

      let expected = '';
      if (fs.existsSync(path.join(EXAMPLES_DIR, rootFile))) {
        const rootBin = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, rootFile)));
        const rootMsg = decodeMessage(rootBin);
        expected = rootMsg.tag === TAG_STATE_ROOT ? toHex(rootMsg.state_root) : '';
      }

      const match = actual === expected;
      D(`Block ${blockNum}: entries=${kvs.length} match=${match} actual=${actual.slice(0,16)} expected=${expected.slice(0,16)}`);

      if (!match) {
        // Check which entries are C1 vs C3
        let c1Count = 0, c2Count = 0, c3Count = 0;
        for (const [k] of kvs) {
          if (k.slice(1).every(b => b === 0)) c1Count++;
          else if (k[0] === 255) c2Count++;
          else c3Count++;
        }
        D(`  C1=${c1Count} C2=${c2Count} C3=${c3Count}`);
      }
    }

    D(`Done.`);
  }, 600000);
});
