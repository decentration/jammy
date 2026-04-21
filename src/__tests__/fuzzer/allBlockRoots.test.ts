/**
 * Verify ALL block state roots from the fuzzer no_forks example.
 * Identify the first block where our root diverges from expected.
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

describe('All block state root verification', () => {
  it('verifies state roots for all blocks', async () => {
    const D = (msg: string) => console.log(`ROOT ${msg}`);

    // Initialize
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;
    let state = deserializeState(initMsg.initialize.state);

    // Check init state root
    const initRootFile = path.join(EXAMPLES_DIR, '00000001_target_state_root.bin');
    if (fs.existsSync(initRootFile)) {
      const rootMsg = decodeMessage(new Uint8Array(fs.readFileSync(initRootFile)));
      const expected = rootMsg.tag === TAG_STATE_ROOT ? toHex(rootMsg.state_root) : '';
      const kvs = serializeState(state);
      const actual = computeRoot(kvs);
      const match = actual === expected;
      D(`Block 1 (init): ${match ? 'PASS' : 'FAIL'} entries=${kvs.length}`);
      if (!match) {
        D(`  expected: ${expected}`);
        D(`  actual:   ${actual}`);
      }
    }

    // Process blocks 2..101
    for (let blockNum = 2; blockNum <= 101; blockNum++) {
      const blockFile = path.join(EXAMPLES_DIR, `${String(blockNum).padStart(8, '0')}_fuzzer_import_block.bin`);
      if (!fs.existsSync(blockFile)) break;

      const bin = new Uint8Array(fs.readFileSync(blockFile));
      const msg = decodeMessage(bin);
      if (msg.tag !== TAG_IMPORT_BLOCK) break;

      const bs = stateToBlockState(state);
      const bi = blockToBlockInput(msg.block);
      const { postState } = await applyBlockStf(bs, bi);
      state = blockStateToState(postState, state);

      // Check root
      const rootFile = path.join(EXAMPLES_DIR, `${String(blockNum).padStart(8, '0')}_target_state_root.bin`);
      if (fs.existsSync(rootFile)) {
        const rootMsg = decodeMessage(new Uint8Array(fs.readFileSync(rootFile)));
        const expected = rootMsg.tag === TAG_STATE_ROOT ? toHex(rootMsg.state_root) : '';
        const kvs = serializeState(state);
        const actual = computeRoot(kvs);
        const match = actual === expected;
        D(`Block ${blockNum} (slot=${(state as any).timeslotIndex}): ${match ? 'PASS' : 'FAIL'} entries=${kvs.length}`);
        if (!match) {
          D(`  expected: ${expected}`);
          D(`  actual:   ${actual}`);
        }
      }
    }

    D(`Done.`);
  }, 1200000);
});
