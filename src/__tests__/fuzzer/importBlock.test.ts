/**
 * Integration test: ImportBlock through the full STF pipeline.
 *
 * Loads Initialize + ImportBlock from fuzzer binary traces, runs
 * stateToBlockState → applyBlockStf → blockStateToState → reserialize → trie root.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from '@jest/globals';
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

function computeRoot(kvs: [Uint8Array, Uint8Array][]): Uint8Array {
  const kvs32: [Uint8Array, Uint8Array][] = kvs.map(([k, v]) => {
    const key32 = new Uint8Array(32);
    key32.set(k);
    return [key32, v] as [Uint8Array, Uint8Array];
  });
  const db = createMemTrieDB();
  return buildTrieRoot(db, kvs32);
}

describe('ImportBlock integration', () => {
  it('processes first block through STF pipeline without crashing', async () => {
    // Load Initialize
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    expect(initMsg.tag).toBe(TAG_INITIALIZE);
    if (initMsg.tag !== TAG_INITIALIZE) return;

    // Deserialize state from KVs
    const state = deserializeState(initMsg.initialize.state);

    // Verify initial state root
    const initRoot = computeRoot(initMsg.initialize.state);
    expect(toHex(initRoot)).toBe('0x591de2394a0d5f71af530a794c92c37847bddaefb78e33c0c3e76c58fbb139c8');

    // Load first ImportBlock
    const blockBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000002_fuzzer_import_block.bin')
    ));
    const blockMsg = decodeMessage(blockBin);
    expect(blockMsg.tag).toBe(TAG_IMPORT_BLOCK);
    if (blockMsg.tag !== TAG_IMPORT_BLOCK) return;

    // Convert State → BlockState
    const blockState = stateToBlockState(state);
    const blockInput = blockToBlockInput(blockMsg.block);

    // Run the full STF pipeline
    const preEta0 = new Uint8Array(blockState.eta[0]); // copy before STF mutates
    const result = await applyBlockStf(blockState, blockInput);

    // Check if postState fields match between orchestrator and the final State
    const postState2 = blockStateToState(result.postState, state);
    console.log('[debug] postState.tau:', result.postState.tau, '→ State.timeslotIndex:', postState2.timeslotIndex);
    console.log('[debug] postState.eta[0]:', toHex(result.postState.eta[0]).slice(0, 20));
    console.log('[debug] State.entropyPool[0]:', toHex(postState2.entropyPool[0]).slice(0, 20));
    console.log('[debug] postState.beta same ref?', result.postState.beta === postState2.recentBlocks);
    console.log('[debug] postState.vals_curr[0].blocks:', result.postState.vals_curr_stats[0]?.blocks);

    // Convert back to State
    const postState = blockStateToState(result.postState, state);

    // Re-serialize and compute new state root
    const postKvs = serializeState(postState);
    const postRoot = computeRoot(postKvs);

    // The root should be a valid 32-byte hash (not all zeros)
    expect(postRoot.length).toBe(32);
    console.log(`[test] Post-block state root: ${toHex(postRoot)}`);

    // Compare against expected state root from fuzzer trace
    const expectedBinPath2 = path.join(EXAMPLES_DIR, '00000002_target_state_root.bin');
    if (fs.existsSync(expectedBinPath2)) {
      const expectedBin2 = new Uint8Array(fs.readFileSync(expectedBinPath2));
      const expectedMsg2 = decodeMessage(expectedBin2);
      if (expectedMsg2.tag === TAG_STATE_ROOT) {
        expect(toHex(postRoot)).toBe(toHex(expectedMsg2.state_root));
      }
    }

    // Per-chapter diff: compare pre-STF KVs vs post-STF KVs
    const preMap = new Map<string, Uint8Array>();
    for (const [k, v] of initMsg.initialize.state) preMap.set(toHex(k), v);
    const postMap = new Map<string, Uint8Array>();
    for (const [k, v] of postKvs) postMap.set(toHex(k), v);

    // Chapter names for C1 keys
    const chapterNames: Record<number, string> = {
      1: 'α auth_pools', 2: 'φ auth_queues', 3: 'β recent_blocks',
      4: 'γ gamma', 5: 'ψ judgements', 6: 'η entropy',
      7: 'ι validators_next', 8: 'κ validators_curr', 9: 'λ validators_prev',
      10: 'ρ pending_reports', 11: 'τ timeslot', 12: 'χ privileges',
      13: 'π statistics', 14: 'ϑ ready_queue', 15: 'ξ accumulated',
      16: 'θ service_code_map',
    };

    console.log('\n--- Chapter diff (pre vs post) ---');
    for (const [keyHex, preVal] of preMap) {
      const postVal = postMap.get(keyHex);
      const keyBytes = initMsg.initialize.state.find(([k]: [Uint8Array, Uint8Array]) => toHex(k) === keyHex)![0];
      const ch = keyBytes[0];
      const label = chapterNames[ch] ?? `ch${ch}`;
      if (!postVal) {
        console.log(`  MISSING: ${label} (key=${keyHex.slice(0, 20)}...)`);
      } else if (toHex(preVal) !== toHex(postVal)) {
        console.log(`  CHANGED: ${label} — ${preVal.length}B → ${postVal.length}B`);
      }
    }
    for (const [keyHex] of postMap) {
      if (!preMap.has(keyHex)) {
        const keyBytes = postKvs.find(([k]: [Uint8Array, Uint8Array]) => toHex(k) === keyHex)![0];
        console.log(`  NEW: ch${keyBytes[0]} (key=${keyHex.slice(0, 20)}...)`);
      }
    }
    // Dump changed chapters fully
    for (const [keyHex, postVal] of postMap) {
      const preVal = preMap.get(keyHex);
      if (!preVal || toHex(preVal) === toHex(postVal)) continue;
      const keyBytes = postKvs.find(([k]: [Uint8Array, Uint8Array]) => toHex(k) === keyHex)![0];
      const ch = keyBytes[0];
      const name = chapterNames[ch] ?? `ch${ch}`;
      // Find first byte diff position
      let diffAt = -1;
      for (let i = 0; i < Math.min(preVal.length, postVal.length); i++) {
        if (preVal[i] !== postVal[i]) { diffAt = i; break; }
      }
      console.log(`[dump] ${name}: first diff at byte ${diffAt}, sizes ${preVal.length}→${postVal.length}`);
      if (diffAt >= 0) {
        const s = Math.max(0, diffAt - 2);
        const e = Math.min(postVal.length, diffAt + 10);
        console.log(`[dump]   pre[${s}..${e}]: ${toHex(preVal.slice(s, e))}`);
        console.log(`[dump]   post[${s}..${e}]: ${toHex(postVal.slice(s, e))}`);
      }
    }
    console.log('--- end diff ---');

    // Compare against expected state root from fuzzer trace (if available)
    const expectedBinPath = path.join(EXAMPLES_DIR, '00000002_target_state_root.bin');
    if (fs.existsSync(expectedBinPath)) {
      const expectedBin = new Uint8Array(fs.readFileSync(expectedBinPath));
      const expectedMsg = decodeMessage(expectedBin);
      if (expectedMsg.tag === TAG_STATE_ROOT) {
        console.log(`[test] Expected state root: ${toHex(expectedMsg.state_root)}`);
      }
    }
  }, 30000);

  it('checks whether blockStateToState roundtrip is lossless (no STF)', () => {
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;

    const state = deserializeState(initMsg.initialize.state);

    // Round-trip through stateToBlockState → blockStateToState (no STF changes)
    const blockState = stateToBlockState(state);
    const roundtrippedState = blockStateToState(blockState as any, state);

    const preKvs = serializeState(state);
    const postKvs = serializeState(roundtrippedState);

    const preRoot = computeRoot(preKvs);
    const postRoot = computeRoot(postKvs);
    console.log(`[convert-rt] Pre root:  ${toHex(preRoot)}`);
    console.log(`[convert-rt] Post root: ${toHex(postRoot)}`);
    console.log(`[convert-rt] Match: ${toHex(preRoot) === toHex(postRoot)}`);

    // Find diffs
    const preMap = new Map<string, Uint8Array>();
    for (const [k, v] of preKvs) preMap.set(toHex(k), v);
    const postMap = new Map<string, Uint8Array>();
    for (const [k, v] of postKvs) postMap.set(toHex(k), v);

    for (const [keyHex, preVal] of preMap) {
      const postVal = postMap.get(keyHex);
      if (!postVal) {
        console.log(`[convert-rt] MISSING: ${keyHex.slice(0, 10)}`);
      } else if (toHex(preVal) !== toHex(postVal)) {
        const keyBytes = preKvs.find(([k]: [Uint8Array, Uint8Array]) => toHex(k) === keyHex)![0];
        console.log(`[convert-rt] CHANGED ch${keyBytes[0]}: ${preVal.length}B → ${postVal.length}B`);
      }
    }
    for (const [keyHex] of postMap) {
      if (!preMap.has(keyHex)) console.log(`[convert-rt] NEW: ${keyHex.slice(0, 10)}`);
    }
  }, 30000);

  it('dumps intermediate STF values for manual verification', async () => {
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;

    const state = deserializeState(initMsg.initialize.state);
    const blockBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000002_fuzzer_import_block.bin')
    ));
    const blockMsg = decodeMessage(blockBin);
    if (blockMsg.tag !== TAG_IMPORT_BLOCK) return;

    const blockInput = blockToBlockInput(blockMsg.block);
    const { header } = blockInput;

    // Dump header fields
    console.log('[header] slot:', header.slot);
    console.log('[header] parent:', toHex(header.parent));
    console.log('[header] parent_state_root:', toHex(header.parent_state_root));
    console.log('[header] extrinsic_hash:', toHex(header.extrinsic_hash));
    console.log('[header] entropy_source:', toHex(header.entropy_source));
    console.log('[header] author_index:', header.author_index);
    console.log('[header] seal length:', header.seal?.length ?? 'null');

    // Get genesis η₀
    console.log('[eta] genesis η₀:', toHex(state.entropyPool[0]));
    console.log('[eta] genesis η₁:', toHex(state.entropyPool[1]));

    // GP 6.22: η₀' = H(η₀ ⌢ Y(HV))
    // Y(HV) extracts 32-byte VRF output from 96-byte Bandersnatch signature
    const { hash } = await import('../../utils/crypto');
    const { ietfVrfOutput } = await import('../../ffi/ring-vrf-ffi/ring_vrf_ffi');

    // Extract Y(HV) via FFI
    const yHV = ietfVrfOutput(header.entropy_source);
    console.log('[eta] Y(HV):', toHex(yHV));

    // Compute η₀' = H(η₀ ⌢ Y(HV))
    const concatY = new Uint8Array(64);
    concatY.set(state.entropyPool[0], 0);
    concatY.set(yHV, 32);
    const eta0_correct = hash(concatY);
    console.log('[eta] H(η₀ ⌢ Y(HV)):', toHex(eta0_correct));

    // Compute header hash
    const { HeaderCodec } = await import('../../codecs/HeaderCodec');
    const fullHeaderBytes = HeaderCodec.enc(header);
    console.log('[header] full encoded length:', fullHeaderBytes.length);
    const sealLen = header.seal ? header.seal.length : 1;
    const unsealedBytes = fullHeaderBytes.slice(0, fullHeaderBytes.length - sealLen);
    console.log('[header] unsealed length:', unsealedBytes.length);
    const headerHash = hash(unsealedBytes);
    const unsealedHash = hash(unsealedBytes);
    console.log('[header] H(EU(H)):', toHex(unsealedHash));
    const sealedHash = hash(fullHeaderBytes);
    console.log('[header] H(E(H)):', toHex(sealedHash));

    // Dump genesis β structure
    const genesisBlocks = state.recentBlocks as any;
    if (genesisBlocks?.history) {
      console.log('[beta] genesis history length:', genesisBlocks.history.length);
      for (let i = 0; i < genesisBlocks.history.length; i++) {
        const b = genesisBlocks.history[i];
        console.log(`[beta] block[${i}] header_hash:`, toHex(b.header_hash));
        console.log(`[beta] block[${i}] beefy_root:`, toHex(b.beefy_root));
        console.log(`[beta] block[${i}] state_root:`, toHex(b.state_root));
        console.log(`[beta] block[${i}] reported:`, b.reported?.length ?? 0);
      }
      console.log('[beta] genesis MMR peaks:', genesisBlocks.mmr?.peaks?.length ?? 0);
    }

    // Run STF and check post β
    const blockState = stateToBlockState(state);
    const result = await applyBlockStf(blockState, blockInput);

    const postBeta = result.postState.beta;
    console.log('[beta-post] history length:', postBeta.history.length);
    for (let i = 0; i < postBeta.history.length; i++) {
      const b = postBeta.history[i];
      console.log(`[beta-post] block[${i}] header_hash:`, toHex(b.header_hash));
      console.log(`[beta-post] block[${i}] beefy_root:`, toHex(b.beefy_root));
      console.log(`[beta-post] block[${i}] state_root:`, toHex(b.state_root));
      console.log(`[beta-post] block[${i}] reported:`, b.reported?.length ?? 0);
    }
    console.log('[beta-post] MMR peaks:', postBeta.mmr.peaks.length);
    for (let i = 0; i < postBeta.mmr.peaks.length; i++) {
      const p = postBeta.mmr.peaks[i];
      console.log(`[beta-post] peak[${i}]:`, p ? toHex(p) : 'null');
    }
  }, 30000);

  it('isolates which chapter causes the root mismatch', async () => {
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;

    const state = deserializeState(initMsg.initialize.state);
    const blockBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000002_fuzzer_import_block.bin')
    ));
    const blockMsg = decodeMessage(blockBin);
    if (blockMsg.tag !== TAG_IMPORT_BLOCK) return;

    const blockState = stateToBlockState(state);
    const blockInput = blockToBlockInput(blockMsg.block);
    const result = await applyBlockStf(blockState, blockInput);
    const postState = blockStateToState(result.postState, state);

    // Pre-STF KVs (genesis) and post-STF KVs
    const preKvs = serializeState(state);
    const postKvs = serializeState(postState);

    // Build maps by key hex
    const preMap = new Map<string, [Uint8Array, Uint8Array]>();
    for (const [k, v] of preKvs) preMap.set(toHex(k), [k, v]);
    const postMap = new Map<string, [Uint8Array, Uint8Array]>();
    for (const [k, v] of postKvs) postMap.set(toHex(k), [k, v]);

    // Changed chapter keys (C1 keys where value differs)
    const changedKeys: string[] = [];
    for (const [keyHex, [, preVal]] of preMap) {
      const postEntry = postMap.get(keyHex);
      if (postEntry && toHex(preVal) !== toHex(postEntry[1])) {
        changedKeys.push(keyHex);
      }
    }

    const expectedRoot = '0x4db696ca71a8b48ffce08844f96fb88037d1ba842162f51537322dcb927da757';

    // For each changed chapter, revert it to pre-STF and compute root
    for (const revertKey of changedKeys) {
      const hybridKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
        if (toHex(k) === revertKey) {
          return preMap.get(revertKey)!;
        }
        return [k, v];
      });
      const hybridRoot = computeRoot(hybridKvs);
      const ch = preMap.get(revertKey)![0][0];
      const chapterNames: Record<number, string> = {
        3: 'β', 6: 'η', 11: 'τ', 13: 'π',
      };
      console.log(`[isolate] Revert ${chapterNames[ch] ?? `ch${ch}`} → root: ${toHex(hybridRoot)} ${toHex(hybridRoot) === expectedRoot ? '✓ MATCH' : ''}`);
    }

    // Also try reverting ALL changed chapters (should give genesis root)
    const allRevertKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
      const preEntry = preMap.get(toHex(k));
      if (preEntry && toHex(preEntry[1]) !== toHex(v)) {
        return preEntry;
      }
      return [k, v];
    });
    const allRevertRoot = computeRoot(allRevertKvs);
    console.log(`[isolate] Revert ALL → root: ${toHex(allRevertRoot)} (should be genesis: 0x591de2...)`);

    // Try pairwise reverts
    for (let i = 0; i < changedKeys.length; i++) {
      for (let j = i + 1; j < changedKeys.length; j++) {
        const revertSet = new Set([changedKeys[i], changedKeys[j]]);
        const hybridKvs2: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
          if (revertSet.has(toHex(k))) {
            return preMap.get(toHex(k))!;
          }
          return [k, v];
        });
        const hybridRoot2 = computeRoot(hybridKvs2);
        const ch1 = preMap.get(changedKeys[i])![0][0];
        const ch2 = preMap.get(changedKeys[j])![0][0];
        const cn: Record<number, string> = { 3: 'β', 6: 'η', 11: 'τ', 13: 'π' };
        const match = toHex(hybridRoot2) === expectedRoot ? ' ✓ MATCH!' : '';
        console.log(`[isolate] Revert ${cn[ch1]}+${cn[ch2]} → ${toHex(hybridRoot2).slice(0, 20)}...${match}`);
      }
    }

    // Try triple reverts (keep only one change)
    for (let keep = 0; keep < changedKeys.length; keep++) {
      const revertSet = new Set(changedKeys.filter((_, i) => i !== keep));
      const hybridKvs3: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
        if (revertSet.has(toHex(k))) {
          return preMap.get(toHex(k))!;
        }
        return [k, v];
      });
      const hybridRoot3 = computeRoot(hybridKvs3);
      const ch = preMap.get(changedKeys[keep])![0][0];
      const cn: Record<number, string> = { 3: 'β', 6: 'η', 11: 'τ', 13: 'π' };
      const match = toHex(hybridRoot3) === expectedRoot ? ' ✓ MATCH!' : '';
      console.log(`[isolate] Only ${cn[ch]} changed → ${toHex(hybridRoot3).slice(0, 20)}...${match}`);
    }

    // Check ALL chapters for encoding differences (not just changed ones)
    console.log('\n[all-chapters] Checking all KVs...');
    const preKeySet = new Set(preKvs.map(([k]) => toHex(k)));
    const postKeySet = new Set(postKvs.map(([k]) => toHex(k)));
    for (const [k, v] of postKvs) {
      const kHex = toHex(k);
      if (!preKeySet.has(kHex)) {
        console.log(`[all-chapters] NEW in post: ch${k[0]} key=${kHex.slice(0, 20)}`);
      }
    }
    for (const [k, v] of preKvs) {
      const kHex = toHex(k);
      if (!postKeySet.has(kHex)) {
        console.log(`[all-chapters] MISSING in post: ch${k[0]} key=${kHex.slice(0, 20)}`);
      }
    }
    console.log(`[all-chapters] pre KVs: ${preKvs.length}, post KVs: ${postKvs.length}`);

    // Check if auth_pools (ch1) encoding changed
    const ch1Pre = preKvs.find(([k]) => k[0] === 1);
    const ch1Post = postKvs.find(([k]) => k[0] === 1);
    if (ch1Pre && ch1Post) {
      const same = toHex(ch1Pre[1]) === toHex(ch1Post[1]);
      console.log(`[all-chapters] α (ch1) auth_pools: ${same ? 'SAME' : 'DIFFERENT'} (${ch1Pre[1].length}B → ${ch1Post[1].length}B)`);
      if (!same) {
        // Find first diff
        for (let i = 0; i < Math.min(ch1Pre[1].length, ch1Post[1].length); i++) {
          if (ch1Pre[1][i] !== ch1Post[1][i]) {
            console.log(`[all-chapters]   first diff at byte ${i}`);
            break;
          }
        }
      }
    }

    // Check ch2 (auth_queues)
    const ch2Pre = preKvs.find(([k]) => k[0] === 2);
    const ch2Post = postKvs.find(([k]) => k[0] === 2);
    if (ch2Pre && ch2Post) {
      console.log(`[all-chapters] φ (ch2) auth_queues: ${toHex(ch2Pre[1]) === toHex(ch2Post[1]) ? 'SAME' : 'DIFFERENT'}`);
    }

    // Now try: keep all post-STF but dump each changed chapter's exact bytes
    for (const chKey of changedKeys) {
      const [key, preVal] = preMap.get(chKey)!;
      const [, postVal] = postMap.get(chKey)!;
      const ch = key[0];
      const chapterNames: Record<number, string> = {
        3: 'β', 6: 'η', 11: 'τ', 13: 'π',
      };
      console.log(`[bytes] ${chapterNames[ch] ?? `ch${ch}`}: pre=${preVal.length}B post=${postVal.length}B`);
      console.log(`[bytes]   pre: ${toHex(preVal).slice(0, 80)}...`);
      console.log(`[bytes]   post: ${toHex(postVal).slice(0, 80)}...`);
    }
  }, 30000);

  it('processes multiple blocks sequentially', async () => {
    // Load Initialize
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;

    let state = deserializeState(initMsg.initialize.state);
    // Debug: check auth pool uniqueness
    {
      const authPools = (state as any).authorization;
      if (authPools) {
        for (let c = 0; c < authPools.length; c++) {
          const pool = authPools[c];
          const hashes = pool.map((h: Uint8Array) => toHex(h));
          const unique = new Set(hashes);
          console.log(`[init-auth] core ${c}: pool.len=${pool.length} unique=${unique.size} first=${hashes[0]?.slice(0,20)}...`);
        }
      }
      const authQueues = (state as any).coreQueue;
      if (authQueues) {
        const allSame = authQueues.every((h: Uint8Array) => toHex(h) === toHex(authQueues[0]));
        console.log(`[init-auth] queue.len=${authQueues.length} allSame=${allSame} first=${toHex(authQueues[0]).slice(0,20)}...`);
      }
    }
    let passed = 0;
    const MAX_BLOCKS = 10;
    let lastHeaderHash: Uint8Array | null = null;

    for (let blockNum = 2; blockNum <= MAX_BLOCKS + 1; blockNum++) {
      const blockFile = path.join(EXAMPLES_DIR,
        `${String(blockNum).padStart(8, '0')}_fuzzer_import_block.bin`);
      const rootFile = path.join(EXAMPLES_DIR,
        `${String(blockNum).padStart(8, '0')}_target_state_root.bin`);

      if (!fs.existsSync(blockFile)) break;

      const blockBin = new Uint8Array(fs.readFileSync(blockFile));
      const blockMsg = decodeMessage(blockBin);
      if (blockMsg.tag !== TAG_IMPORT_BLOCK) break;

      const blockState = stateToBlockState(state);
      const blockInput = blockToBlockInput(blockMsg.block);
      // Log extrinsic counts for this block
      const ext = blockInput.extrinsic;
      console.log(`[block ${blockNum-1}] slot=${blockInput.header.slot} author=${blockInput.header.author_index} ext: t=${ext.tickets.length} p=${ext.preimages.length} g=${ext.guarantees.length} a=${ext.assurances.length}`);
      // Check parent_state_root vs our computed pre-state root
      {
        const preKvsCheck = serializeState(state);
        const preRootCheck = computeRoot(preKvsCheck);
        const parentSR = blockInput.header.parent_state_root;
        const preMatch = toHex(preRootCheck) === toHex(parentSR);
        console.log(`[block ${blockNum-1}] parent_state_root match: ${preMatch}`);
        if (!preMatch) {
          console.log(`  our pre-root:    ${toHex(preRootCheck)}`);
          console.log(`  header parent_sr: ${toHex(parentSR)}`);
        }
      }
      // Dump guarantee details for block with guarantees
      for (const g of ext.guarantees) {
        console.log(`  guarantee: core=${g.report.core_index} results=${g.report.results.length} sigs=${g.signatures.length} signers=[${g.signatures.map((s: any) => s.validator_index).join(',')}]`);
        for (const r of g.report.results) {
          const rl = r.refine_load;
          console.log(`    result: svc=${r.service_id} gas=${r.accumulate_gas} refine_load={gas_used=${rl.gas_used} imports=${rl.imports} ext_count=${rl.extrinsic_count} ext_size=${rl.extrinsic_size} exports=${rl.exports}}`);
        }
        console.log(`    pkg_spec.exports_root: ${toHex(g.report.package_spec.exports_root).slice(0, 30)}...`);
      }
      // Dump assurance details
      for (const a of ext.assurances) {
        console.log(`  assurance: validator=${a.validator_index} bitfield=${toHex(a.bitfield)}`);
      }
      // Debug: check VRF output for this block
      const { ietfVrfOutput } = await import('../../ffi/ring-vrf-ffi/ring_vrf_ffi');
      const vrfY = ietfVrfOutput(blockInput.header.entropy_source);
      console.log(`[block ${blockNum-1}] vrfY: ${toHex(vrfY).slice(0, 40)}...`);
      console.log(`[block ${blockNum-1}] entropy_source len=${blockInput.header.entropy_source.length} hex=${toHex(blockInput.header.entropy_source).slice(0, 40)}...`);

      // Verify header hash chain
      const { HeaderCodec: HC } = await import('../../codecs/HeaderCodec');
      const { hash: hashFn } = await import('../../utils/crypto');
      const headerBytes = HC.enc(blockInput.header);
      const headerHash = hashFn(headerBytes);
      console.log(`[block ${blockNum-1}] header_hash: ${toHex(headerHash).slice(0, 30)}...`);
      if (lastHeaderHash) {
        const parentField = toHex(blockInput.header.parent);
        const expectedParent = toHex(lastHeaderHash);
        const parentMatch = parentField === expectedParent;
        console.log(`[block ${blockNum-1}] parent_match: ${parentMatch} (parent=${parentField.slice(0, 20)}... expected=${expectedParent.slice(0, 20)}...)`);
      }
      lastHeaderHash = headerHash;

      // Pre-STF roundtrip check: stateToBlockState → blockStateToState WITHOUT STF
      {
        const noStfState = blockStateToState(blockState, state);
        const noStfKvs = serializeState(noStfState);
        const preKvsForCheck = serializeState(state);
        const noStfRoot = computeRoot(noStfKvs);
        const preRoot = computeRoot(preKvsForCheck);
        const rtMatch = toHex(noStfRoot) === toHex(preRoot);
        if (!rtMatch) {
          console.log(`[block ${blockNum-1}] ROUNDTRIP BUG! pre-root=${toHex(preRoot).slice(0,20)}... noStf-root=${toHex(noStfRoot).slice(0,20)}...`);
          // Find which chapters changed
          const preM = new Map(preKvsForCheck.map(([k,v]: [Uint8Array,Uint8Array]) => [toHex(k), toHex(v)]));
          const chN: Record<number,string> = { 1:'α', 2:'φ', 3:'β', 4:'γ', 5:'ψ', 6:'η', 7:'ι', 8:'κ', 9:'λ', 10:'ρ', 11:'τ', 12:'χ', 13:'π', 14:'ϑ', 15:'ξ', 16:'θ', 255:'δ' };
          for (const [k, v] of noStfKvs) {
            const kh = toHex(k);
            const orig = preM.get(kh);
            if (orig && orig !== toHex(v)) {
              const name = chN[k[0]] ?? `ch${k[0]}`;
              console.log(`  [rt-diff] ${name} changed! orig=${(orig.length-2)/2}B new=${v.length}B`);
            }
          }
          // Check for missing/new keys
          const noStfM = new Map(noStfKvs.map(([k,v]: [Uint8Array,Uint8Array]) => [toHex(k), toHex(v)]));
          for (const [kh] of preM) { if (!noStfM.has(kh)) console.log(`  [rt-diff] MISSING key ch${parseInt(kh.slice(2,4),16)}`); }
          for (const [k] of noStfKvs) { const kh = toHex(k); if (!preM.has(kh)) console.log(`  [rt-diff] NEW key ch${k[0]}`); }
        } else {
          console.log(`[block ${blockNum-1}] roundtrip OK (no STF)`);
        }
      }

      const result = await applyBlockStf(blockState, blockInput);
      // Debug: check specific post-state values
      console.log(`[block ${blockNum-1}] post eta[0]: ${toHex(result.postState.eta[0])}`);
      console.log(`[block ${blockNum-1}] post tau: ${result.postState.tau}`);
      console.log(`[block ${blockNum-1}] post rho: [${(result.postState.rho ?? []).map((r: any) => r ? `t=${r.timeout ?? r.t}` : 'null').join(', ')}]`);
      // Verify eta[0] computation manually
      if (blockNum === 6) { // block 5
        const { blake2bConcat } = await import('../../stf/safrole/helpers');
        const preEta0 = blockState.eta[0];
        console.log(`[block 5] pre eta[0]:  ${toHex(preEta0)}`);
        console.log(`[block 5] vrfY:        ${toHex(vrfY)}`);
        const manualEta0 = blake2bConcat(preEta0, vrfY, 32);
        console.log(`[block 5] manual eta0: ${toHex(manualEta0)}`);
        console.log(`[block 5] stf eta0:    ${toHex(result.postState.eta[0])}`);
        console.log(`[block 5] eta match:   ${toHex(manualEta0) === toHex(result.postState.eta[0])}`);
        // Also check eta[1..3] didn't change (no epoch boundary)
        console.log(`[block 5] eta[1] same: ${toHex(blockState.eta[1]) === toHex(result.postState.eta[1])}`);
        console.log(`[block 5] eta[2] same: ${toHex(blockState.eta[2]) === toHex(result.postState.eta[2])}`);
        console.log(`[block 5] eta[3] same: ${toHex(blockState.eta[3]) === toHex(result.postState.eta[3])}`);
        // Check auth_pools change
        console.log(`[block 5] auth_pools[0] len: ${result.postState.auth_pools?.[0]?.length}`);
        console.log(`[block 5] auth_pools[1] len: ${result.postState.auth_pools?.[1]?.length}`);
        // Check if all pool entries are the same
        const pool0 = result.postState.auth_pools?.[0] ?? [];
        const pool0First = pool0.length > 0 ? toHex(pool0[0]) : 'empty';
        const pool0AllSame = pool0.every((e: Uint8Array) => toHex(e) === pool0First);
        console.log(`[block 5] pool0 allSame=${pool0AllSame} val=${pool0First.slice(0, 20)}...`);
        const pool1 = result.postState.auth_pools?.[1] ?? [];
        const pool1First = pool1.length > 0 ? toHex(pool1[0]) : 'empty';
        const pool1AllSame = pool1.every((e: Uint8Array) => toHex(e) === pool1First);
        console.log(`[block 5] pool1 allSame=${pool1AllSame} val=${pool1First.slice(0, 20)}...`);
        // Dump auth_queues[c][5] (what gets pushed)
        const aq0 = result.postState.auth_queues?.[0]?.[5];
        const aq1 = result.postState.auth_queues?.[1]?.[5];
        console.log(`[block 5] queue[0][5]=${aq0 ? toHex(aq0).slice(0, 20) : 'undef'}... queue[1][5]=${aq1 ? toHex(aq1).slice(0, 20) : 'undef'}...`);
        // Check if queue values match pool values
        if (aq0 && pool0First !== 'empty') console.log(`[block 5] queue[0][5]==pool[0][0]: ${toHex(aq0) === pool0First}`);
        // Dump ρ core 1 report details
        const rho1 = result.postState.rho?.[1];
        if (rho1) {
          const r = (rho1 as any).report ?? (rho1 as any).r;
          if (r) {
            console.log(`[block 5] rho[1] core=${r.core_index} pkg_hash=${toHex(r.package_spec?.hash ?? new Uint8Array(0)).slice(0,20)}...`);
            console.log(`[block 5] rho[1] results=${r.results?.length} auth_hash=${toHex(r.authorizer_hash ?? new Uint8Array(0)).slice(0,20)}...`);
          }
        }
        // Check accumulated queue
        console.log(`[block 5] accumulated: [${(result.postState.accumulated ?? []).map((a: any) => a?.length ?? 'undef').join(',')}]`);
        console.log(`[block 5] ready_queue: [${(result.postState.ready_queue ?? []).map((r: any) => r?.length ?? 'undef').join(',')}]`);
      }
      // Debug: auth_pools state at each block
      console.log(`[block ${blockNum-1}] auth_pools: [${(result.postState.auth_pools ?? []).map((p: any) => p?.length ?? '?').join(',')}]`);

      const postState = blockStateToState(result.postState, state);
      // Debug: dump ServiceAccountHeader after conversion
      const svcs = postState.services as any;
      for (const [sid, acct] of Object.entries(svcs).slice(0, 3)) {
        const h = (acct as any).header;
        const rawC3Len = (acct as any)._rawC3?.length ?? 0;
        if (h) console.log(`[svc-post-convert] id=${sid} creation=${h.creation_slot} accumulation=${h.accumulation_slot} items=${h.items} footprint=${h.footprint} balance=${h.balance} _rawC3=${rawC3Len}`);
      }

      // π diagnostic: encode each sub-component separately
      {
        const { StatisticsCodec } = await import('../../stf/statistics/codecs/StatisticsCodec');
        const { CoresStatisticsCodec } = await import('../../codecs/CoresStatisticsCodec');
        const { ServicesStatisticsCodec } = await import('../../codecs/ServicesStatisticsCodec');
        const vs = postState.validatorStatistics;
        const sf = StatisticsCodec.enc({ vals_curr_stats: vs.vals_curr, vals_last_stats: vs.vals_last });
        const sc = CoresStatisticsCodec.enc(vs.cores);
        const ss = ServicesStatisticsCodec.enc(vs.services);
        console.log(`[π-diag] statsFlat=${sf.length}B cores=${sc.length}B svc=${ss.length}B total=${sf.length+sc.length+ss.length}B`);
        console.log(`[π-diag] cores hex: ${toHex(sc)}`);
        console.log(`[π-diag] svc hex: ${toHex(ss)}`);
        const bi = (_: any, v: any) => typeof v === 'bigint' ? v.toString() : v;
        console.log(`[π-diag] cores[0]: ${JSON.stringify(vs.cores?.[0], bi)}`);
        console.log(`[π-diag] cores[1]: ${JSON.stringify(vs.cores?.[1], bi)}`);
        console.log(`[π-diag] services: ${JSON.stringify(vs.services?.map((s: any) => ({id: s.id, ...s.record})), bi)}`);
      }

      const postKvs = serializeState(postState);
      const postRoot = computeRoot(postKvs);

      // Check expected root
      if (fs.existsSync(rootFile)) {
        const rootBin = new Uint8Array(fs.readFileSync(rootFile));
        const rootMsg = decodeMessage(rootBin);
        if (rootMsg.tag === TAG_STATE_ROOT) {
          const match = toHex(postRoot) === toHex(rootMsg.state_root);
          console.log(`[block ${blockNum - 1}] root: ${match ? '✓' : '✗'} ${toHex(postRoot).slice(0, 20)}...`);
          if (!match) {
            console.log(`  expected: ${toHex(rootMsg.state_root).slice(0, 20)}...`);
            // DUMP all KV pairs for this block
            console.log(`  === BLOCK ${blockNum-1} KV DUMP (${postKvs.length} pairs) ===`);
            const _chD: Record<number, string> = { 1: 'α', 2: 'φ', 3: 'β', 4: 'γ', 5: 'ψ', 6: 'η', 7: 'ι', 8: 'κ', 9: 'λ', 10: 'ρ', 11: 'τ', 12: 'χ', 13: 'π', 14: 'ϑ', 15: 'ξ', 16: 'θ', 255: 'δ' };
            for (let ki = 0; ki < postKvs.length; ki++) {
              const [k, v] = postKvs[ki];
              const ch = k[0];
              const nm = _chD[ch] ?? (ch === 0 ? 'C3' : `ch${ch}`);
              const valHash = toHex(v).slice(0, 20);
              console.log(`  KV[${ki}] ${nm} key=${toHex(k)} vLen=${v.length} vHead=${valHash}...`);
            }
            // TARGETED DIAGNOSTIC: compare each chapter individually
            {
              const preKvs2 = serializeState(state);
              const postKvs2 = postKvs;
              const { PendingReportsCodec: PRC } = await import('../../state/serialization/codecs/PendingReportsCodec');
              const { ReportCodec: RC } = await import('../../codecs/ReportCodec');
              // Find ρ pre and post
              const rhoPreKv = preKvs2.find(([k]) => k[0] === 10);
              const rhoPostKv = postKvs2.find(([k]) => k[0] === 10);
              if (rhoPreKv && rhoPostKv) {
                const rhoPre = PRC.dec(rhoPreKv[1]);
                const rhoPost = PRC.dec(rhoPostKv[1]);
                console.log(`  [ρ-diag] pre: ${rhoPre.length} entries, post: ${rhoPost.length} entries`);
                for (let i = 0; i < rhoPost.length; i++) {
                  const pre = rhoPre[i];
                  const post = rhoPost[i];
                  if (pre && post) {
                    const preEnc = RC.enc(pre.r);
                    const postEnc = RC.enc(post.r);
                    const reportsMatch = toHex(preEnc) === toHex(postEnc);
                    console.log(`  [ρ-diag] entry[${i}]: pre.t=${pre.t} post.t=${post.t} report_bytes pre=${preEnc.length} post=${postEnc.length} match=${reportsMatch}`);
                    if (!reportsMatch) {
                      // Find first difference
                      const minLen = Math.min(preEnc.length, postEnc.length);
                      for (let j = 0; j < minLen; j++) {
                        if (preEnc[j] !== postEnc[j]) {
                          console.log(`  [ρ-diag] entry[${i}] first diff at byte ${j}: pre=0x${preEnc[j].toString(16)} post=0x${postEnc[j].toString(16)}`);
                          console.log(`  [ρ-diag] pre context: ${toHex(preEnc.slice(Math.max(0,j-5), j+10))}`);
                          console.log(`  [ρ-diag] post context: ${toHex(postEnc.slice(Math.max(0,j-5), j+10))}`);
                          break;
                        }
                      }
                    }
                  } else if (!pre && post) {
                    const postEnc = RC.enc(post.r);
                    console.log(`  [ρ-diag] entry[${i}]: NEW post.t=${post.t} report_bytes=${postEnc.length}`);
                  } else if (pre && !post) {
                    console.log(`  [ρ-diag] entry[${i}]: REMOVED pre.t=${pre.t}`);
                  }
                }
                // Also: roundtrip the ρ post value and check
                const rhoReEnc = PRC.enc(rhoPost);
                const rhoMatch = toHex(rhoReEnc) === toHex(rhoPostKv[1]);
                console.log(`  [ρ-diag] ρ roundtrip match=${rhoMatch} enc=${rhoReEnc.length}B stored=${rhoPostKv[1].length}B`);
                if (!rhoMatch) {
                  for (let j = 0; j < Math.min(rhoReEnc.length, rhoPostKv[1].length); j++) {
                    if (rhoReEnc[j] !== rhoPostKv[1][j]) {
                      console.log(`  [ρ-diag] roundtrip first diff at byte ${j}: re-enc=0x${rhoReEnc[j].toString(16)} stored=0x${rhoPostKv[1][j].toString(16)}`);
                      break;
                    }
                  }
                }
              }
              // Also check β roundtrip
              const betaPreKv = preKvs2.find(([k]) => k[0] === 3);
              const betaPostKv = postKvs2.find(([k]) => k[0] === 3);
              if (betaPostKv && betaPreKv) {
                const { RecentBlocksCodec: RBC } = await import('../../stf/history/codecs/RecentBlocksCodec');
                const betaDec = RBC.dec(betaPostKv[1]);
                const betaReEnc = RBC.enc(betaDec);
                const betaMatch = toHex(betaReEnc) === toHex(betaPostKv[1]);
                console.log(`  [β-diag] roundtrip match=${betaMatch} enc=${betaReEnc.length}B stored=${betaPostKv[1].length}B`);
                const betaPreDec = RBC.dec(betaPreKv[1]);
                console.log(`  [β-diag] pre: ${betaPreDec.history.length} entries, mmr peaks=${betaPreDec.mmr.peaks.filter((p: any) => p !== null).length}/${betaPreDec.mmr.peaks.length}`);
                console.log(`  [β-diag] post: ${betaDec.history.length} entries, mmr peaks=${betaDec.mmr.peaks.filter((p: any) => p !== null).length}/${betaDec.mmr.peaks.length}`);
                for (let i = 0; i < betaDec.history.length; i++) {
                  const e = betaDec.history[i];
                  console.log(`  [β-diag] post entry[${i}]: reported=${e.reported?.length ?? 0} sr=${toHex(e.state_root).slice(0,16)}... hh=${toHex(e.header_hash).slice(0,16)}...`);
                }
              }
              // Check π roundtrip
              const piPostKv = postKvs2.find(([k]) => k[0] === 13);
              if (piPostKv) {
                // π = concat(StatisticsCodec, CoresStatisticsCodec, ServicesStatisticsCodec)
                // Roundtrip through decode→encode should preserve bytes
                const { StatisticsCodec: SC } = await import('../../stf/statistics/codecs/StatisticsCodec');
                const valBytes = 6 * 24 * 2; // 6 validators * 24 bytes * 2 (curr+last) = 288
                const piVal = piPostKv[1].slice(0, valBytes);
                const piCoresSvc = piPostKv[1].slice(valBytes);
                const statsDec = SC.dec(piVal);
                const statsReEnc = SC.enc(statsDec);
                const statsMatch = toHex(statsReEnc) === toHex(piVal);
                console.log(`  [π-diag] vals roundtrip match=${statsMatch} enc=${statsReEnc.length}B stored=${piVal.length}B`);
              }
            }
            // Log which KVs differ
            const preKvs = serializeState(state);
            const preMap = new Map<string, string>();
            for (const [k, v] of preKvs) preMap.set(toHex(k), toHex(v));
            const postMap = new Map<string, string>();
            for (const [k, v] of postKvs) postMap.set(toHex(k), toHex(v));
            const chapterNames: Record<number, string> = {
              1: 'α', 2: 'φ', 3: 'β', 4: 'γ', 5: 'ψ', 6: 'η',
              7: 'ι', 8: 'κ', 9: 'λ', 10: 'ρ', 11: 'τ', 12: 'χ',
              13: 'π', 14: 'ϑ', 15: 'ξ', 16: 'θ', 255: 'δ',
            };
            // Changed
            for (const [kh, pv] of postMap) {
              const prev = preMap.get(kh);
              if (prev !== pv) {
                const keyBytes = postKvs.find(([k]) => toHex(k) === kh)![0];
                const ch = keyBytes[0];
                const name = chapterNames[ch] ?? `ch${ch}`;
                console.log(`  [diff] ${name} (${kh.slice(0, 20)}...) val changed (${prev ? prev.length/2 : 'NEW'}→${pv.length/2} bytes)`);
              }
            }
            // New keys
            for (const [kh] of postMap) {
              if (!preMap.has(kh)) {
                const keyBytes = postKvs.find(([k]) => toHex(k) === kh)![0];
                const ch = keyBytes[0];
                const name = chapterNames[ch] ?? `ch${ch}`;
                console.log(`  [new] ${name} key ${kh.slice(0, 20)}...`);
              }
            }
            // Isolation: revert each changed C1 chapter individually
            const expectedHex = toHex(rootMsg.state_root);
            const changedC1Keys: string[] = [];
            for (const [kh, pv] of postMap) {
              const prev = preMap.get(kh);
              if (prev !== pv && prev !== undefined) changedC1Keys.push(kh);
            }
            for (const revertKey of changedC1Keys) {
              const hybridKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                if (toHex(k) === revertKey) {
                  const preEntry = preKvs.find(([pk]) => toHex(pk) === revertKey);
                  return preEntry ?? [k, v];
                }
                return [k, v];
              });
              const hybridRoot = computeRoot(hybridKvs);
              const keyBytes = postKvs.find(([k]) => toHex(k) === revertKey)![0];
              const ch = keyBytes[0];
              const name = chapterNames[ch] ?? `ch${ch}`;
              console.log(`  [isolate] revert ${name} → ${toHex(hybridRoot).slice(0, 20)}... ${toHex(hybridRoot) === expectedHex ? '✓ MATCH' : ''}`);
            }
            // Also try reverting all new C3 keys (remove them)
            {
              const hybridKvs = postKvs.filter(([k]) => preMap.has(toHex(k)));
              const hybridRoot = computeRoot(hybridKvs);
              console.log(`  [isolate] remove new C3s → ${toHex(hybridRoot).slice(0, 20)}... ${toHex(hybridRoot) === expectedHex ? '✓ MATCH' : ''}`);
            }
            // Try keeping only specific chapters changed, revert rest
            // Keep only β,η,τ (chapters that change for empty blocks too)
            {
              const keepChanged = new Set(['03', '06', '0b']); // β,η,τ
              const hybridKvs: [Uint8Array, Uint8Array][] = postKvs
                .filter(([k]) => preMap.has(toHex(k))) // remove new keys
                .map(([k, v]) => {
                  const kh = toHex(k);
                  const ch = k[0].toString(16).padStart(2, '0');
                  const prev = preKvs.find(([pk]) => toHex(pk) === kh);
                  if (prev && preMap.get(kh) !== toHex(v) && !keepChanged.has(ch)) {
                    return prev; // revert
                  }
                  return [k, v];
                });
              const hybridRoot = computeRoot(hybridKvs);
              console.log(`  [isolate] keep only β,η,τ → ${toHex(hybridRoot).slice(0, 20)}... ${toHex(hybridRoot) === expectedHex ? '✓ MATCH' : ''}`);
            }
            // Brute-force: try all 2^N combinations of reverting changed C1 chapters
            {
              const chNames: Record<number, string> = { 3:'β', 6:'η', 10:'ρ', 11:'τ', 13:'π', 15:'ξ', 255:'δ' };
              for (let mask = 0; mask < (1 << changedC1Keys.length); mask++) {
                const revertSet = new Set<string>();
                const keepList: string[] = [];
                for (let i = 0; i < changedC1Keys.length; i++) {
                  if (mask & (1 << i)) {
                    revertSet.add(changedC1Keys[i]);
                  } else {
                    const kb = preKvs.find(([pk]) => toHex(pk) === changedC1Keys[i])![0];
                    keepList.push(chNames[kb[0]] ?? `ch${kb[0]}`);
                  }
                }
                // Also try with and without new C3 keys
                for (const removeC3 of [false, true]) {
                  let hybridKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                    const kh = toHex(k);
                    if (revertSet.has(kh)) {
                      const preEntry = preKvs.find(([pk]) => toHex(pk) === kh);
                      return preEntry ?? [k, v];
                    }
                    return [k, v];
                  });
                  if (removeC3) {
                    hybridKvs = hybridKvs.filter(([k]) => preMap.has(toHex(k)));
                  }
                  const hybridRoot = computeRoot(hybridKvs);
                  if (toHex(hybridRoot) === expectedHex) {
                    console.log(`  [COMBO-MATCH] keep=[${keepList.join(',')}] removeC3=${removeC3} → ✓ MATCH!`);
                  }
                }
              }
              console.log(`  [combo] brute-force of ${1 << changedC1Keys.length} × 2 combos done`);
            }
            // Count KVs
            console.log(`  [kv-count] pre=${preKvs.length} post=${postKvs.length} (diff=${postKvs.length - preKvs.length})`);
            // Check rho length
            console.log(`  [rho] length=${result.postState.rho?.length}`);
            console.log(`  [accumulated] length=${result.postState.accumulated?.length} last-bucket=${result.postState.accumulated?.[result.postState.accumulated.length-1]?.length}`);
            // Check for missing or extra keys
            for (const [kh] of preMap) {
              if (!postMap.has(kh)) {
                console.log(`  [MISSING key] ${kh.slice(0, 30)}...`);
              }
            }
            // Check unchanged chapters: do they still serialize identically?
            const unchangedChapters = [...preMap.entries()].filter(([kh, pv]) => postMap.get(kh) === pv);
            const changedChapters = [...preMap.entries()].filter(([kh, pv]) => postMap.has(kh) && postMap.get(kh) !== pv);
            console.log(`  [chapters] unchanged=${unchangedChapters.length} changed=${changedChapters.length}`);

            // For β specifically, dump the reported array
            const betaPost = result.postState.beta;
            if (betaPost?.history) {
              const lastBlock = betaPost.history[betaPost.history.length - 1];
              console.log(`  [β.reported] count=${lastBlock?.reported?.length ?? 0}`);
              for (const r of lastBlock?.reported ?? []) {
                console.log(`    hash=${toHex(r.hash).slice(0, 20)}... exports_root=${toHex(r.exports_root).slice(0, 20)}...`);
              }
            }
            // Dump the reportedSegments that feed into history
            console.log(`  [reportedSegments] count=${(result as any)._reportedSegments?.length ?? 'N/A'}`);
            // Log specific state values for manual verification
            const bs = result.postState;
            console.log(`  [services_stats] count=${bs.services_statistics?.length} ids=${bs.services_statistics?.map(s => s.id).join(',')}`);
            for (const s of bs.services_statistics ?? []) {
              console.log(`    svc ${s.id}: acc_count=${s.record.accumulate_count} acc_gas=${s.record.accumulate_gas_used} ref_count=${s.record.refinement_count} ref_gas=${s.record.refinement_gas_used}`);
            }
            console.log(`  [cores_stats] count=${bs.cores_statistics?.length}`);
            for (let i = 0; i < (bs.cores_statistics?.length ?? 0); i++) {
              const c = bs.cores_statistics![i];
              const nonZero = Object.entries(c).filter(([_, v]) => v !== 0 && v !== 0n);
              if (nonZero.length > 0) console.log(`    core ${i}: ${nonZero.map(([k, v]) => `${k}=${v}`).join(', ')}`);
            }
            // Dump pre-state δ for comparison
            for (const [k, v] of preKvs) {
              if (k[0] === 255) console.log(`  [δ-pre] len=${v.length} hex=${toHex(v)}`);
              if (k[0] === 13) console.log(`  [π-pre] len=${v.length} hex=${toHex(v)}`);
              if (k[0] === 6) console.log(`  [η-pre] len=${v.length} hex=${toHex(v)}`);
              if (k[0] === 3) console.log(`  [β-pre] len=${v.length} hex=${toHex(v)}`);
            }
            // Dump specific chapter bytes for debugging
            for (const [k, v] of postKvs) {
              const ch = k[0];
              if (ch === 10) { // ρ
                console.log(`  [ρ-bytes] len=${v.length} hex=${toHex(v)}`);
                console.log(`  [ρ-rho] arr_len=${bs.rho?.length}`);
                for (let ri = 0; ri < (bs.rho?.length ?? 0); ri++) {
                  const re = bs.rho![ri];
                  if (re) console.log(`    rho[${ri}]: w=${toHex((re as any).w ?? (re as any).report?.package_spec?.hash ?? new Uint8Array(0)).slice(0, 20)}... t=${(re as any).t ?? (re as any).timeout}`);
                  else console.log(`    rho[${ri}]: null`);
                }
              }
              if (ch === 11) console.log(`  [τ-bytes] len=${v.length} hex=${toHex(v)}`); // τ
              if (ch === 15) console.log(`  [ξ-bytes] len=${v.length} hex=${toHex(v)}`); // ξ
              if (ch === 13) console.log(`  [π-bytes] len=${v.length} hex=${toHex(v)}`); // π FULL
              if (ch === 6) console.log(`  [η-bytes] len=${v.length} hex=${toHex(v)}`); // η FULL
              if (ch === 3) console.log(`  [β-bytes] len=${v.length} hex=${toHex(v)}`); // β FULL
              if (ch === 255) console.log(`  [δ-bytes] len=${v.length} hex=${toHex(v)}`); // δ
            }
            // Verify: serialize→deserialize→serialize roundtrip
            const reDesState = deserializeState(postKvs);
            const reSerKvs = serializeState(reDesState);
            const reSerRoot = computeRoot(reSerKvs);
            console.log(`  [roundtrip] postKvs=${postKvs.length} reSerKvs=${reSerKvs.length} rootMatch=${toHex(postRoot) === toHex(reSerRoot)}`);
            if (postKvs.length !== reSerKvs.length) {
              console.log(`  [roundtrip] KV count mismatch!`);
            }
            // Check for KV differences
            const reSerMap = new Map<string, string>();
            for (const [k, v] of reSerKvs) reSerMap.set(toHex(k), toHex(v));
            for (const [kh, pv] of postMap) {
              const rv = reSerMap.get(kh);
              if (rv !== pv) {
                const keyBytes = postKvs.find(([k]) => toHex(k) === kh)![0];
                const ch = keyBytes[0];
                console.log(`  [roundtrip-diff] ch${ch} key=${kh.slice(0, 20)}... val differs`);
              }
            }
            for (const [kh] of reSerMap) {
              if (!postMap.has(kh)) {
                console.log(`  [roundtrip-extra] key=${kh.slice(0, 20)}...`);
              }
            }
            // Try ALL pair combinations of reverts
            const allChanged = [...changedC1Keys];
            for (let i = 0; i < allChanged.length; i++) {
              for (let j = i + 1; j < allChanged.length; j++) {
                const revertSet = new Set([allChanged[i], allChanged[j]]);
                const hybridKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                  const kh = toHex(k);
                  if (revertSet.has(kh)) {
                    const preEntry = preKvs.find(([pk]) => toHex(pk) === kh);
                    return preEntry ?? [k, v];
                  }
                  return [k, v];
                });
                const hybridRoot = computeRoot(hybridKvs);
                if (toHex(hybridRoot) === expectedHex) {
                  const names = [...revertSet].map(kh => {
                    const kb = postKvs.find(([k]) => toHex(k) === kh)![0];
                    return chapterNames[kb[0]] ?? `ch${kb[0]}`;
                  });
                  console.log(`  [isolate] revert pair {${names.join(',')}} → MATCH!`);
                }
              }
            }
            // Try all triple combinations
            for (let i = 0; i < allChanged.length; i++) {
              for (let j = i + 1; j < allChanged.length; j++) {
                for (let k2 = j + 1; k2 < allChanged.length; k2++) {
                  const revertSet = new Set([allChanged[i], allChanged[j], allChanged[k2]]);
                  const hybridKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                    const kh = toHex(k);
                    if (revertSet.has(kh)) {
                      const preEntry = preKvs.find(([pk]) => toHex(pk) === kh);
                      return preEntry ?? [k, v];
                    }
                    return [k, v];
                  });
                  const hybridRoot = computeRoot(hybridKvs);
                  if (toHex(hybridRoot) === expectedHex) {
                    const names = [...revertSet].map(kh => {
                      const kb = postKvs.find(([k]) => toHex(k) === kh)![0];
                      return chapterNames[kb[0]] ?? `ch${kb[0]}`;
                    });
                    console.log(`  [isolate] revert triple {${names.join(',')}} → MATCH!`);
                  }
                }
              }
            }
            // Try reverting all C1 chapters BUT keeping new C3 keys
            {
              const revertAll = new Set(allChanged);
              const hybridKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                const kh = toHex(k);
                if (revertAll.has(kh)) {
                  const preEntry = preKvs.find(([pk]) => toHex(pk) === kh);
                  return preEntry ?? [k, v];
                }
                return [k, v];
              });
              const hybridRoot = computeRoot(hybridKvs);
              console.log(`  [isolate] revert ALL C1 keep C3s → ${toHex(hybridRoot).slice(0, 20)}... ${toHex(hybridRoot) === expectedHex ? '✓ MATCH' : ''}`);
            }
            // Try reverting all C1 AND removing new C3 keys (should = genesis root for block 3)
            {
              const revertAll = new Set(allChanged);
              const hybridKvs: [Uint8Array, Uint8Array][] = postKvs
                .filter(([k]) => preMap.has(toHex(k)))
                .map(([k, v]) => {
                  const kh = toHex(k);
                  if (revertAll.has(kh)) {
                    const preEntry = preKvs.find(([pk]) => toHex(pk) === kh);
                    return preEntry ?? [k, v];
                  }
                  return [k, v];
                });
              const hybridRoot = computeRoot(hybridKvs);
              const preRoot = computeRoot(preKvs);
              console.log(`  [isolate] revert ALL C1+C3 → ${toHex(hybridRoot).slice(0, 20)}... (pre-block root: ${toHex(preRoot).slice(0, 20)}...)`);
            }
            // Combinatorial: vary all changed chapters + C3
            const chToKey2 = new Map<number, string>();
            for (const kh of changedC1Keys) {
              const keyBytes = postKvs.find(([k]) => toHex(k) === kh)![0];
              chToKey2.set(keyBytes[0], kh);
            }
            const varyCh = [...chToKey2.entries()].sort((a, b) => a[0] - b[0]);
            const chNames2: Record<number, string> = { 3:'β', 6:'η', 10:'ρ', 11:'τ', 13:'π', 15:'ξ', 255:'δ' };
            // 2^(N+1) combinations (N chapters + C3)
            const N = varyCh.length;
            console.log(`  [combo] Testing ${2**(N+1)} combos over ${varyCh.map(([c]) => chNames2[c] ?? `ch${c}`).join(',')} + C3`);
            let found = false;
            for (let mask = 0; mask < 2**(N+1); mask++) {
              const keepC3 = !!(mask & (1 << N));
              const revertSet = new Set<string>();
              const label: string[] = [];
              for (let b = 0; b < N; b++) {
                const keep = !!(mask & (1 << b));
                if (!keep) {
                  revertSet.add(varyCh[b][1]);
                  label.push(`-${chNames2[varyCh[b][0]] ?? `ch${varyCh[b][0]}`}`);
                } else {
                  label.push(`+${chNames2[varyCh[b][0]] ?? `ch${varyCh[b][0]}`}`);
                }
              }
              label.push(keepC3 ? '+C3' : '-C3');
              const hybridKvs: [Uint8Array, Uint8Array][] = postKvs
                .filter(([k]) => {
                  if (!preMap.has(toHex(k)) && !keepC3) return false;
                  return true;
                })
                .map(([k, v]) => {
                  const kh = toHex(k);
                  if (revertSet.has(kh)) {
                    const preEntry = preKvs.find(([pk]) => toHex(pk) === kh);
                    return preEntry ?? [k, v];
                  }
                  return [k, v];
                });
              const hybridRoot = computeRoot(hybridKvs);
              if (toHex(hybridRoot) === expectedHex) {
                console.log(`  [combo] ${label.join(' ')} → MATCH!`);
                found = true;
              }
            }
            if (!found) {
              console.log(`  [combo] No combination of chapter reverts + C3 removal matched!`);
              // Debug: dump ALL chapter bytes (pre vs post) to find unexpected unchanged chapters
              const chNames3: Record<number, string> = { 1:'α', 2:'φ', 3:'β', 4:'γ', 5:'ψ', 6:'η', 7:'ι', 8:'κ', 9:'λ', 10:'ρ', 11:'τ', 12:'χ', 13:'π', 14:'ϑ', 15:'ξ', 16:'θ', 255:'δ' };
              for (const [k, v] of preKvs) {
                const kh = toHex(k);
                const postV = postMap.get(kh);
                const ch = k[0];
                const name = chNames3[ch] ?? `ch${ch}`;
                const same = postV === toHex(v);
                if (same) {
                  console.log(`  [unchanged] ${name} key=${kh.slice(0,20)}... (${v.length}B)`);
                } else if (postV) {
                  const postBytes = postKvs.find(([pk]) => toHex(pk) === kh)![1];
                  console.log(`  [CHANGED] ${name} key=${kh.slice(0,20)}... pre=${v.length}B post=${postBytes.length}B`);
                  // Show first differing byte
                  for (let i = 0; i < Math.min(v.length, postBytes.length); i++) {
                    if (v[i] !== postBytes[i]) {
                      console.log(`    first diff at byte ${i}: pre=0x${v[i].toString(16).padStart(2,'0')} post=0x${postBytes[i].toString(16).padStart(2,'0')}`);
                      break;
                    }
                  }
                  if (v.length !== postBytes.length) console.log(`    length diff: ${v.length} → ${postBytes.length}`);
                } else {
                  console.log(`  [MISSING-IN-POST] ${name} key=${kh} (${v.length}B)`);
                }
              }
              // Check for new keys in post not in pre
              for (const [k, v] of postKvs) {
                const kh = toHex(k);
                if (!preMap.has(kh)) {
                  const ch = k[0];
                  const name = chNames3[ch] ?? `ch${ch}`;
                  console.log(`  [NEW-IN-POST] ${name} key=${kh.slice(0,20)}... (${v.length}B)`);
                }
              }
              // Also: try substituting EACH unchanged chapter with all-zeros to see effect
              const unchangedKeys = [...preMap.entries()]
                .filter(([kh, pv]) => postMap.get(kh) === pv)
                .map(([kh]) => kh);
              console.log(`  [unchanged-count] ${unchangedKeys.length} unchanged chapters out of ${preKvs.length}`);

              // === ENHANCED DEBUG: deep chapter analysis ===
              const chNames4: Record<number, string> = { 1:'α', 2:'φ', 3:'β', 4:'γ', 5:'ψ', 6:'η', 7:'ι', 8:'κ', 9:'λ', 10:'ρ', 11:'τ', 12:'χ', 13:'π', 14:'ϑ', 15:'ξ', 16:'θ', 255:'δ' };

              // 1. Print each changed chapter's pre/post hex (first 40 chars)
              console.log(`\n  === CHANGED CHAPTER SUMMARY ===`);
              const changedEntries: { name: string; ch: number; kh: string; preHex: string; postHex: string; preBytes: Uint8Array; postBytes: Uint8Array }[] = [];
              for (const kh of changedC1Keys) {
                const keyBytes = postKvs.find(([k]) => toHex(k) === kh)![0];
                const ch = keyBytes[0];
                const name = chNames4[ch] ?? `ch${ch}`;
                const preEntry = preKvs.find(([pk]) => toHex(pk) === kh)!;
                const postEntry = postKvs.find(([k]) => toHex(k) === kh)!;
                const preHex = toHex(preEntry[1]);
                const postHex = toHex(postEntry[1]);
                console.log(`  [changed] ${name} (ch${ch}): pre=${preHex.slice(0, 42)} post=${postHex.slice(0, 42)}`);
                changedEntries.push({ name, ch, kh, preHex, postHex, preBytes: preEntry[1], postBytes: postEntry[1] });
              }

              // 2. Cross-chapter swap: for each changed chapter, try replacing with every OTHER chapter's pre value
              console.log(`\n  === CROSS-CHAPTER SWAP TEST ===`);
              for (const target of changedEntries) {
                for (const donor of changedEntries) {
                  if (target.kh === donor.kh) continue;
                  // Replace target's post value with donor's pre value
                  const hybridKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                    if (toHex(k) === target.kh) {
                      // Use donor's pre bytes but with target's key
                      return [k, donor.preBytes] as [Uint8Array, Uint8Array];
                    }
                    return [k, v];
                  });
                  const hybridRoot = computeRoot(hybridKvs);
                  if (toHex(hybridRoot) === expectedHex) {
                    console.log(`  [cross-swap] MATCH! Replace ${target.name} post with ${donor.name} pre`);
                  }
                }
              }

              // 3. Zero-fill test: replace each chapter with all-zero bytes (same length)
              console.log(`\n  === ZERO-FILL CHAPTER TEST ===`);
              const fullPostRoot = toHex(computeRoot(postKvs));
              console.log(`  [zero] full post root: ${fullPostRoot.slice(0, 42)}`);
              console.log(`  [zero] expected root:  ${expectedHex.slice(0, 42)}`);

              // Compute hamming-like distance between two hex roots (count differing chars)
              function hexDist(a: string, b: string): number {
                let d = 0;
                for (let i = 0; i < Math.min(a.length, b.length); i++) {
                  if (a[i] !== b[i]) d++;
                }
                return d;
              }

              const fullPostDist = hexDist(fullPostRoot, expectedHex);
              console.log(`  [zero] fullPost→expected hex char dist: ${fullPostDist}`);

              for (const entry of changedEntries) {
                // a) Replace with zeros
                const zeroKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                  if (toHex(k) === entry.kh) {
                    return [k, new Uint8Array(v.length)] as [Uint8Array, Uint8Array];
                  }
                  return [k, v];
                });
                const zeroRoot = toHex(computeRoot(zeroKvs));
                const zeroDist = hexDist(zeroRoot, expectedHex);

                // b) Revert to pre
                const revertKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                  if (toHex(k) === entry.kh) {
                    return [k, entry.preBytes] as [Uint8Array, Uint8Array];
                  }
                  return [k, v];
                });
                const revertRoot = toHex(computeRoot(revertKvs));
                const revertDist = hexDist(revertRoot, expectedHex);

                const closerZero = zeroDist < fullPostDist ? 'CLOSER' : zeroDist === fullPostDist ? 'SAME' : 'farther';
                const closerRevert = revertDist < fullPostDist ? 'CLOSER' : revertDist === fullPostDist ? 'SAME' : 'farther';

                console.log(`  [zero] ${entry.name}: zero→dist=${zeroDist}(${closerZero}) revert→dist=${revertDist}(${closerRevert}) | zeroRoot=${zeroRoot.slice(0, 30)} revertRoot=${revertRoot.slice(0, 30)}`);
              }

              // 4. C3 inclusion/exclusion with full post values
              console.log(`\n  === C3 INCLUSION/EXCLUSION WITH ALL POST VALUES ===`);
              {
                const postWithC3 = postKvs; // already has C3
                const postWithoutC3 = postKvs.filter(([k]) => preMap.has(toHex(k)));
                const rootWith = toHex(computeRoot(postWithC3));
                const rootWithout = toHex(computeRoot(postWithoutC3));
                const distWith = hexDist(rootWith, expectedHex);
                const distWithout = hexDist(rootWithout, expectedHex);
                console.log(`  [c3] with C3:    ${rootWith.slice(0, 42)} dist=${distWith} ${rootWith === expectedHex ? 'MATCH!' : ''}`);
                console.log(`  [c3] without C3: ${rootWithout.slice(0, 42)} dist=${distWithout} ${rootWithout === expectedHex ? 'MATCH!' : ''}`);
              }

              // 5. Per-chapter: try all post + C3 included/excluded, with EACH chapter zeroed
              console.log(`\n  === PER-CHAPTER ZERO + C3 TOGGLE ===`);
              for (const entry of changedEntries) {
                for (const withC3 of [true, false]) {
                  let kvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                    if (toHex(k) === entry.kh) {
                      return [k, new Uint8Array(v.length)] as [Uint8Array, Uint8Array];
                    }
                    return [k, v];
                  });
                  if (!withC3) {
                    kvs = kvs.filter(([k]) => preMap.has(toHex(k)));
                  }
                  const root = toHex(computeRoot(kvs));
                  if (root === expectedHex) {
                    console.log(`  [zero+c3] MATCH! ${entry.name}=zero, C3=${withC3 ? 'included' : 'excluded'}`);
                  }
                }
              }

              // 6. Distance ranking: which single revert gets closest to expected?
              console.log(`\n  === SINGLE REVERT DISTANCE RANKING ===`);
              const ranked = changedEntries.map(entry => {
                const revertKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                  if (toHex(k) === entry.kh) return [k, entry.preBytes] as [Uint8Array, Uint8Array];
                  return [k, v];
                });
                const revertRoot = toHex(computeRoot(revertKvs));
                const dist = hexDist(revertRoot, expectedHex);
                return { name: entry.name, ch: entry.ch, dist, root: revertRoot };
              }).sort((a, b) => a.dist - b.dist);
              for (const r of ranked) {
                console.log(`  [rank] revert ${r.name}: dist=${r.dist} root=${r.root.slice(0, 42)}`);
              }

              // 7. Byte-level diff: for each changed chapter, show WHERE the pre→post diff is
              console.log(`\n  === BYTE-LEVEL DIFF SUMMARY ===`);
              for (const entry of changedEntries) {
                const pre = entry.preBytes;
                const post = entry.postBytes;
                const diffPositions: number[] = [];
                const maxLen = Math.max(pre.length, post.length);
                for (let i = 0; i < maxLen; i++) {
                  if ((pre[i] ?? 0) !== (post[i] ?? 0)) diffPositions.push(i);
                }
                const regions: string[] = [];
                if (diffPositions.length > 0) {
                  let start = diffPositions[0];
                  let end = diffPositions[0];
                  for (let i = 1; i < diffPositions.length; i++) {
                    if (diffPositions[i] <= end + 4) {
                      end = diffPositions[i];
                    } else {
                      regions.push(`${start}-${end}`);
                      start = diffPositions[i];
                      end = diffPositions[i];
                    }
                  }
                  regions.push(`${start}-${end}`);
                }
                console.log(`  [diff] ${entry.name}: ${diffPositions.length} bytes differ, len pre=${pre.length} post=${post.length}, regions=[${regions.slice(0, 10).join(', ')}]${regions.length > 10 ? '...' : ''}`);
              }
            }
            // Check key lengths and padding
            {
              const keyLens = new Map<number, number[]>();
              for (const [k] of postKvs) {
                const ch = k[0];
                const arr = keyLens.get(ch) ?? [];
                arr.push(k.length);
                keyLens.set(ch, arr);
              }
              for (const [ch, lens] of [...keyLens.entries()].sort((a, b) => a[0] - b[0])) {
                const unique = [...new Set(lens)];
                if (unique.some(l => l !== 31)) {
                  console.log(`  [key-len] ch${ch}: ${unique.join(',')}`);
                }
              }
              // Verify computeRoot pads keys to 32
              const sampleKey = postKvs[0][0];
              console.log(`  [key-pad] sample key len=${sampleKey.length}, first bytes=[${Array.from(sampleKey.slice(0, 5)).join(',')}]`);
            }
            // Check if theta (ch16) is present
            {
              const thetaPre = preKvs.find(([k]) => k[0] === 16);
              const thetaPost = postKvs.find(([k]) => k[0] === 16);
              console.log(`  [θ-check] pre=${!!thetaPre} (${thetaPre?.[1]?.length}B) post=${!!thetaPost} (${thetaPost?.[1]?.length}B)`);
              if (thetaPre && thetaPost) {
                console.log(`  [θ-check] match=${toHex(thetaPre[1]) === toHex(thetaPost[1])}`);
              }
              // List ALL chapter IDs present in pre and post
              const preChs = new Set(preKvs.map(([k]) => k[0]));
              const postChs = new Set(postKvs.map(([k]) => k[0]));
              console.log(`  [ch-ids] pre: [${[...preChs].sort((a,b)=>a-b).join(',')}] post: [${[...postChs].sort((a,b)=>a-b).join(',')}]`);
              console.log(`  [ch-ids] pre count: ${preKvs.length} post count: ${postKvs.length}`);
            }
            // === CUSTOM π TEST: construct variants and test against expected root ===
            {
              const { CoresStatisticsCodec } = await import('../../codecs/CoresStatisticsCodec');
              const { ServicesStatisticsCodec } = await import('../../codecs/ServicesStatisticsCodec');
              const { concatAll: cc } = await import('../../codecs/utils');
              const hd = (a: string, b: string) => { let d = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) { if (a[i] !== b[i]) d++; } return d; };

              const πKey = postKvs.find(([k]) => k[0] === 13)![0];
              const πPreBytes = preKvs.find(([k]) => toHex(k) === toHex(πKey))![1];
              const πPostBytes = postKvs.find(([k]) => toHex(k) === toHex(πKey))![1];

              const valStatsPost = πPostBytes.slice(0, 288);
              const coresSvcPre = πPreBytes.slice(288);
              const coresSvcPost = πPostBytes.slice(288);

              console.log(`\n  === CUSTOM π RECONSTRUCTION ===`);
              console.log(`  [π-custom] coresSvc: pre=${toHex(coresSvcPre)} post=${toHex(coresSvcPost)}`);

              // Construct variants
              const coreStatsOnly = CoresStatisticsCodec.enc(result.postState.cores_statistics);
              console.log(`  [π-custom] coresEnc=${toHex(coreStatsOnly)}`);
              const svcBytes = ServicesStatisticsCodec.enc(result.postState.services_statistics);
              console.log(`  [π-custom] svcEnc=${toHex(svcBytes)}`);
              console.log(`  [π-custom] combined=${toHex(cc(coreStatsOnly, svcBytes))}`);
              console.log(`  [π-custom] matchPost=${toHex(cc(coreStatsOnly, svcBytes)) === toHex(coresSvcPost)}`);

              const variants: [string, Uint8Array][] = [
                ['postVals+preCoresSvc', cc(valStatsPost, coresSvcPre)],
                ['postVals+postCores+noSvc', cc(valStatsPost, coreStatsOnly, new Uint8Array([0]))],
                ['postVals+zeroCores+postSvc', cc(valStatsPost, CoresStatisticsCodec.enc(Array.from({ length: 2 }, () => ({ da_load: 0, popularity: 0, imports: 0, extrinsic_count: 0, extrinsic_size: 0, exports: 0, bundle_size: 0, gas_used: 0n }))), svcBytes)],
              ];

              // Extra: try various cores-only variants (no services)
              const preCoresOnly = coresSvcPre.slice(0, coresSvcPre.length - 1); // remove the trailing 0x00 services count
              const variants2: [string, Uint8Array][] = [
                // postVals + preCores + postSvc
                ['postVals+preCores+postSvc', cc(valStatsPost, preCoresOnly, new Uint8Array([0]), svcBytes)],
                // Just validator stats + empty cores + empty services
                ['postVals+emptyCores+emptySvc', cc(valStatsPost, CoresStatisticsCodec.enc(Array.from({ length: 2 }, () => ({ da_load: 0, popularity: 0, imports: 0, extrinsic_count: 0, extrinsic_size: 0, exports: 0, bundle_size: 0, gas_used: 0n }))), new Uint8Array([0]))],
              ];
              const allVariants = [...variants, ...variants2];

              for (const [label, πBytes] of allVariants) {
                const customKvs: [Uint8Array, Uint8Array][] = postKvs.map(([k, v]) => {
                  if (toHex(k) === toHex(πKey)) return [k, πBytes] as [Uint8Array, Uint8Array];
                  return [k, v];
                });
                const root = toHex(computeRoot(customKvs));
                const dist = hd(root, expectedHex);
                console.log(`  [π-custom] ${label}: len=${πBytes.length} dist=${dist} ${root === expectedHex ? '✓ MATCH!' : ''}`);
              }
            }
            // Verify one C3 key manually
            {
              const { hash } = await import('../../utils/crypto');
              const { concatAll } = await import('../../codecs/utils');
              const { makeStateKey } = await import('../../state/serialization/key');
              const { u32 } = await import('scale-ts');
              const storKey = Buffer.from('count_random_storage', 'ascii');
              const padded = new Uint8Array(30);
              padded.set(storKey);
              const h = concatAll(u32.enc(0xFFFFFFFF), padded);
              const hHash = hash(h);
              const trieKey = makeStateKey(u32.enc(0), hHash);
              const trieKeyHex = toHex(trieKey);
              console.log(`  [c3-verify] 'count_random_storage' → trieKey=${trieKeyHex}`);
              // Find this key in the C3 entries
              const c3Match = postKvs.find(([k]) => toHex(k) === trieKeyHex);
              console.log(`  [c3-verify] found=${!!c3Match} val_len=${c3Match?.[1]?.length}`);
              if (c3Match) console.log(`  [c3-verify] val=${toHex(c3Match[1])}`);
            }
            // Dump ALL C3 entries (keys + value summaries) for manual verification
            const c3Entries = postKvs.filter(([k]) => !preMap.has(toHex(k)));
            console.log(`  [c3-entries] count=${c3Entries.length}`);
            for (const [k, v] of c3Entries) {
              console.log(`  [c3] key=${toHex(k)} val_len=${v.length} val_hash=${toHex(v).slice(0, 40)}...`);
            }
            // Dump the storage writes from the PVM for comparison
            for (const acc of result.postState.accounts) {
              const d = acc.data as any;
              const stor = d.storage ?? [];
              if (stor.length > 0) {
                console.log(`  [storage] svc=${acc.id} entries=${stor.length}`);
                for (const e of stor) {
                  const key = e.key ?? e[0];
                  const val = e.value ?? e[1];
                  console.log(`    key=${toHex(key)} val_len=${val.length} val=${toHex(val).slice(0, 40)}...`);
                }
              }
            }
            break;
          }
          passed++;
        }
      }

      state = postState;
    }

    console.log(`[multi-block] ${passed}/${MAX_BLOCKS} blocks passed`);
    expect(passed).toBeGreaterThanOrEqual(1);
  }, 120000);

  it('bisects block 8 STF divergence', async () => {
    // Load init state and process blocks 1-7 (which pass), then bisect block 8
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;
    let state = deserializeState(initMsg.initialize.state);

    // Process blocks 1-7
    for (let blockNum = 2; blockNum <= 8; blockNum++) {
      const blockBin = new Uint8Array(fs.readFileSync(
        path.join(EXAMPLES_DIR, `${String(blockNum).padStart(8, '0')}_fuzzer_import_block.bin`)
      ));
      const blockMsg = decodeMessage(blockBin);
      if (blockMsg.tag !== TAG_IMPORT_BLOCK) break;
      const bs = stateToBlockState(state);
      const bi = blockToBlockInput(blockMsg.block);
      const result = await applyBlockStf(bs, bi);
      state = blockStateToState(result.postState, state);
    }

    // Now load block 8 (file 9) and apply STFs individually
    const blockBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000009_fuzzer_import_block.bin')
    ));
    const blockMsg = decodeMessage(blockBin);
    if (blockMsg.tag !== TAG_IMPORT_BLOCK) return;

    const rootBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000009_target_state_root.bin')
    ));
    const rootMsg = decodeMessage(rootBin);
    const expectedRoot = rootMsg.tag === TAG_STATE_ROOT ? toHex(rootMsg.state_root) : '';

    const blockState = stateToBlockState(state);
    const blockInput = blockToBlockInput(blockMsg.block);
    const { header, extrinsic } = blockInput;

    const preKvs = serializeState(state);
    const preRoot = computeRoot(preKvs);
    console.log(`[bisect] pre-root: ${toHex(preRoot).slice(0, 30)}`);
    console.log(`[bisect] expected: ${expectedRoot.slice(0, 30)}`);

    // Apply STFs one at a time and check root after each
    const { applySafroleStf } = await import('../../stf/safrole/applySafroleStf');
    const { applyAuthorizationsStf } = await import('../../stf/authorizations/applyAuthorizationsStf');
    const { applyStatsStf } = await import('../../stf/statistics/applyStatsStf');
    const { applyHistoryStf } = await import('../../stf/history/applyHistoryStf');
    const { applyAssurancesStf } = await import('../../stf/assurances/applyAssurancesStf');
    const { applyReportsStf } = await import('../../stf/reports/applyReportsStf');
    const { applyAccumulateStf } = await import('../../stf/accumulate/applyAccumulateStf');
    const { ietfVrfOutput } = await import('../../ffi/ring-vrf-ffi/ring_vrf_ffi');
    const { HeaderCodec: HC } = await import('../../codecs/HeaderCodec');
    const { hash: hashFn } = await import('../../utils/crypto');

    const bs = structuredClone(blockState);
    const { CORES_COUNT: CC, AUTH_QUEUE_SIZE: AQS } = await import('../../consts');

    const logRoot = async (label: string) => {
      const s = blockStateToState(structuredClone(bs), state);
      const k = serializeState(s);
      const r = computeRoot(k);
      console.log(`[bisect] ${label.padEnd(25)} ${toHex(r).slice(0, 30)} ${toHex(r) === expectedRoot ? '✓ MATCH' : ''}`);
      return toHex(r);
    };

    // 1. Safrole
    const entropyY = ietfVrfOutput(header.entropy_source);
    const safroleResult = applySafroleStf({
      tau: bs.tau, eta: bs.eta, lambda: bs.lambda, kappa: bs.kappa,
      gamma_k: bs.gamma_k, gamma_a: bs.gamma_a, gamma_s: bs.gamma_s,
      gamma_z: bs.gamma_z, iota: bs.iota, post_offenders: bs.post_offenders,
    }, { slot: header.slot, entropy: entropyY, extrinsic: extrinsic.tickets });
    Object.assign(bs, safroleResult.postState);
    await logRoot('after Safrole');

    // 2. Preimages (no-op for block 8)
    // 3. Disputes (no-op for block 8)

    // 4. Assurances
    const assResult = await applyAssurancesStf(
      { avail_assignments: bs.avail_assignments ?? bs.rho, curr_validators: bs.curr_validators ?? bs.kappa },
      { assurances: extrinsic.assurances, slot: header.slot, parent: header.parent }
    );
    bs.avail_assignments = assResult.postState.avail_assignments;
    await logRoot('after Assurances');

    // 5. Reports — fresh cores stats
    const freshCoresStats = Array.from({ length: CC }, () => ({
      da_load: 0, popularity: 0, imports: 0, extrinsic_count: 0,
      extrinsic_size: 0, exports: 0, bundle_size: 0, gas_used: 0n,
    }));
    const repResult = await applyReportsStf(
      {
        avail_assignments: bs.avail_assignments,
        curr_validators: bs.curr_validators ?? bs.kappa,
        prev_validators: bs.prev_validators ?? bs.lambda,
        entropy: bs.entropy ?? bs.eta,
        offenders: bs.offenders ?? bs.psi?.offenders ?? [],
        recent_blocks: bs.recent_blocks ?? bs.beta,
        auth_pools: bs.auth_pools,
        accounts: bs.accounts,
        cores_statistics: freshCoresStats,
        services_statistics: [] as any[],
      },
      { guarantees: extrinsic.guarantees, slot: header.slot, known_packages: [] }
    );
    bs.avail_assignments = repResult.postState.avail_assignments;
    bs.rho = bs.avail_assignments;
    bs.accounts = repResult.postState.accounts;
    bs.cores_statistics = repResult.postState.cores_statistics;
    bs.services_statistics = repResult.postState.services_statistics;

    // Popularity (GP 13.8)
    for (const a of extrinsic.assurances) {
      const bf = a.bitfield;
      for (let bi = 0; bi < bf.length; bi++) {
        for (let bp = 0; bp < 8; bp++) {
          if (((bf[bi] >> bp) & 1) === 1) {
            const ci = bi * 8 + bp;
            if (ci < bs.cores_statistics.length) bs.cores_statistics[ci].popularity += 1;
          }
        }
      }
    }

    // DA load (GP 13.11)
    const assOk = assResult.output && 'ok' in assResult.output ? assResult.output.ok : null;
    const availableReports = (assOk?.reported ?? []) as any[];
    const W_G = 4104;
    for (const r of availableReports) {
      const ci = (r as any).core_index;
      if (ci !== undefined && ci < bs.cores_statistics.length) {
        const pl = (r as any).package_spec?.length ?? 0;
        const sc = (r as any).package_spec?.exports_count ?? 0;
        bs.cores_statistics[ci].da_load += pl + W_G * Math.ceil(sc * 65 / 64);
      }
    }
    await logRoot('after Reports+pop+da');

    // 6. Accumulate
    const reportsOk = repResult.output && 'ok' in repResult.output ? repResult.output.ok : null;
    const reportedSegments = reportsOk?.reported ?? [];

    const accResult = await applyAccumulateStf(
      {
        slot: bs.slot ?? bs.tau,
        entropy: (bs.entropy ?? bs.eta)[0] as any,
        ready_queue: bs.ready_queue,
        accumulated: bs.accumulated,
        privileges: bs.privileges,
        statistics: bs.statistics,
        accounts: bs.accounts as any,
      },
      { slot: header.slot, reports: availableReports }
    );
    bs.slot = accResult.postState.slot;
    bs.ready_queue = accResult.postState.ready_queue;
    bs.accumulated = accResult.postState.accumulated;
    bs.privileges = accResult.postState.privileges;
    bs.accounts = accResult.postState.accounts as any;
    // Merge stats
    const accStats = accResult.postState.statistics ?? [];
    const mergedMap = new Map<number, any>();
    for (const s of (bs.services_statistics ?? [])) mergedMap.set(s.id, structuredClone(s));
    for (const s of accStats) {
      const ex = mergedMap.get(s.id);
      if (ex) { ex.record.accumulate_count += s.record.accumulate_count; ex.record.accumulate_gas_used += s.record.accumulate_gas_used; }
      else mergedMap.set(s.id, structuredClone(s));
    }
    bs.services_statistics = [...mergedMap.values()].sort((a: any, b: any) => a.id - b.id);
    bs.statistics = bs.services_statistics;
    await logRoot('after Accumulate');

    // 7b. Auth rotation (GP 8.2-8.3, AFTER accumulate)
    {
      const authAuths: { core: number; auth_hash: Uint8Array }[] = [];
      for (const g of extrinsic.guarantees) {
        if (g.report?.authorizer_hash) {
          authAuths.push({ core: g.report.core_index, auth_hash: g.report.authorizer_hash });
        }
      }
      const authResult = applyAuthorizationsStf(
        { auth_pools: bs.auth_pools, auth_queues: bs.auth_queues },
        { slot: header.slot % AQS, auths: authAuths }
      );
      bs.auth_pools = authResult.postState.auth_pools;
    }
    await logRoot('after Auth rotation');

    // 8. Statistics
    const statsResult = applyStatsStf(
      { vals_curr_stats: bs.vals_curr_stats, vals_last_stats: bs.vals_last_stats,
        slot: bs.tau, curr_validators: bs.curr_validators ?? bs.kappa },
      { slot: header.slot, author_index: header.author_index, extrinsic }
    );
    bs.vals_curr_stats = statsResult.postState.vals_curr_stats;
    bs.vals_last_stats = statsResult.postState.vals_last_stats;
    await logRoot('after Statistics');

    // 9. History
    const headerBytes = HC.enc(header);
    const headerHash = hashFn(headerBytes);
    const accRoot = accResult.output?.ok ?? new Uint8Array(32);

    const histResult = applyHistoryStf(
      { beta: bs.beta ?? bs.recent_blocks },
      {
        header_hash: headerHash,
        parent_state_root: header.parent_state_root,
        accumulate_root: accRoot,
        work_packages: reportedSegments.map((seg: any) => ({
          hash: seg.work_package_hash,
          exports_root: seg.segment_tree_root,
        })),
      }
    );
    bs.beta = histResult.postState.beta;
    await logRoot('after History');

    // 10. Set tau
    bs.tau = header.slot;
    const finalRoot = await logRoot('after tau (FINAL)');

    // Also check full applyBlockStf
    const fullResult = await applyBlockStf(blockState, blockInput);
    const fullState = blockStateToState(fullResult.postState, state);
    const fullKvs = serializeState(fullState);
    const fullRoot = computeRoot(fullKvs);
    console.log(`[bisect] full pipeline:  ${toHex(fullRoot).slice(0, 30)} ${toHex(fullRoot) === expectedRoot ? '✓ MATCH' : ''}`);
    console.log(`[bisect] bisect==full: ${finalRoot === toHex(fullRoot)}`);

    // Now check: which chapters differ between bisect and full?
    const bisectState = blockStateToState(structuredClone(bs), state);
    const bisectKvs = serializeState(bisectState);
    const fullMap = new Map(fullKvs.map(([k, v]: [Uint8Array, Uint8Array]) => [toHex(k), toHex(v)]));
    const bisectMap = new Map(bisectKvs.map(([k, v]: [Uint8Array, Uint8Array]) => [toHex(k), toHex(v)]));
    const chN: Record<number, string> = { 1:'α', 2:'φ', 3:'β', 4:'γ', 5:'ψ', 6:'η', 7:'ι', 8:'κ', 9:'λ', 10:'ρ', 11:'τ', 12:'χ', 13:'π', 14:'ϑ', 15:'ξ', 16:'θ', 255:'δ' };
    for (const [kh, bv] of bisectMap) {
      const fv = fullMap.get(kh);
      if (fv !== bv) {
        const keyBytes = bisectKvs.find(([k]: [Uint8Array, Uint8Array]) => toHex(k) === kh)![0];
        console.log(`[bisect-diff] ${chN[keyBytes[0]] ?? `ch${keyBytes[0]}`} differs: bisect=${(bv.length-2)/2}B full=${fv ? (fv.length-2)/2 : 'missing'}B`);
      }
    }
    for (const [kh] of fullMap) {
      if (!bisectMap.has(kh)) {
        const keyBytes = fullKvs.find(([k]: [Uint8Array, Uint8Array]) => toHex(k) === kh)![0];
        console.log(`[bisect-diff] ${chN[keyBytes[0]] ?? `ch${keyBytes[0]}`} in full but missing in bisect`);
      }
    }
  }, 120000);

  it('diagnoses block 5 per-chapter divergence', async () => {
    // Process blocks 1-4
    const initBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')
    ));
    const initMsg = decodeMessage(initBin);
    if (initMsg.tag !== TAG_INITIALIZE) return;
    let state = deserializeState(initMsg.initialize.state);
    for (let blockNum = 2; blockNum <= 5; blockNum++) {
      const bin = new Uint8Array(fs.readFileSync(
        path.join(EXAMPLES_DIR, `${String(blockNum).padStart(8, '0')}_fuzzer_import_block.bin`)
      ));
      const msg = decodeMessage(bin);
      if (msg.tag !== TAG_IMPORT_BLOCK) break;
      const bs = stateToBlockState(state);
      const bi = blockToBlockInput(msg.block);
      const r = await applyBlockStf(bs, bi);
      state = blockStateToState(r.postState, state);
    }

    // Load block 5 (file 6)
    const blockBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000006_fuzzer_import_block.bin')
    ));
    const blockMsg = decodeMessage(blockBin);
    if (blockMsg.tag !== TAG_IMPORT_BLOCK) return;
    const rootBin = new Uint8Array(fs.readFileSync(
      path.join(EXAMPLES_DIR, '00000006_target_state_root.bin')
    ));
    const rootMsg = decodeMessage(rootBin);
    const expectedRoot = rootMsg.tag === TAG_STATE_ROOT ? toHex(rootMsg.state_root) : '';

    // Dump block data for blocks 2-5 (debug)
    for (let blockNum = 2; blockNum <= 6; blockNum++) {
      const bin = new Uint8Array(fs.readFileSync(
        path.join(EXAMPLES_DIR, `${String(blockNum).padStart(8, '0')}_fuzzer_import_block.bin`)
      ));
      const msg = decodeMessage(bin);
      if (msg.tag !== TAG_IMPORT_BLOCK) break;
      const bi = blockToBlockInput(msg.block);
      console.log(`[diag] block ${blockNum-1} (file ${blockNum}): slot=${bi.header.slot} author=${bi.header.author_index} guarantees=${bi.extrinsic.guarantees.length} assurances=${bi.extrinsic.assurances.length}`);
      for (const g of bi.extrinsic.guarantees) {
        console.log(`[diag]   guarantee: core=${g.report.core_index} sigs=${g.signatures.length} sig_validators=[${g.signatures.map((s: any) => s.validator_index).join(',')}]`);
      }
      for (const a of bi.extrinsic.assurances) {
        console.log(`[diag]   assurance: validator=${a.validator_index} bitfield=${toHex(a.bitfield)}`);
      }
    }

    // Dump ρ pre-state for block 5
    const preRho = state.pendingReports as any[];
    for (let c = 0; c < preRho.length; c++) {
      const entry = preRho[c];
      if (entry === null) {
        console.log(`[diag] pre-ρ[${c}]: null`);
      } else {
        const report = entry.r ?? entry.report;
        const timeout = entry.t ?? entry.timeout;
        console.log(`[diag] pre-ρ[${c}]: timeout=${timeout} core=${report?.core_index}`);
      }
    }

    // Pre-state roundtrip test: stateToBlockState → blockStateToState (no STF)
    {
      const rtBs = stateToBlockState(state);
      const rtState = blockStateToState(rtBs as any, state);
      const rtKvs = serializeState(rtState);
      const rtRoot = computeRoot(rtKvs);
      const origKvs = serializeState(state);
      const origRoot = computeRoot(origKvs);
      console.log(`[diag] pre-state RT: orig=${toHex(origRoot).slice(0,30)} rt=${toHex(rtRoot).slice(0,30)} match=${toHex(origRoot) === toHex(rtRoot)}`);
      if (toHex(origRoot) !== toHex(rtRoot)) {
        // Find which chapters differ
        const origMap = new Map(origKvs.map(([k, v]: [Uint8Array, Uint8Array]) => [toHex(k), v]));
        for (const [k, v] of rtKvs) {
          const orig = origMap.get(toHex(k));
          if (!orig || toHex(orig) !== toHex(v)) {
            console.log(`[diag] pre-RT DIFF ch${k[0]}: ${orig?.length ?? 0}B → ${v.length}B`);
          }
        }
      }
    }

    // Serialize pre-state
    const preKvs = serializeState(state);
    const preMap = new Map<string, { key: Uint8Array; value: Uint8Array }>();
    for (const [k, v] of preKvs) preMap.set(toHex(k), { key: k, value: v });

    // Verify header hash: block 6's parent should equal H(E(block5_header))
    {
      const { HeaderCodec: HC } = await import('../../codecs/HeaderCodec');
      const { hash: hashFn } = await import('../../utils/crypto');
      const block5Input = blockToBlockInput(blockMsg.block);
      const block5HeaderBytes = HC.enc(block5Input.header);
      const block5HeaderHash = hashFn(block5HeaderBytes);
      const block6Bin = new Uint8Array(fs.readFileSync(
        path.join(EXAMPLES_DIR, '00000007_fuzzer_import_block.bin')
      ));
      const block6Msg = decodeMessage(block6Bin);
      if (block6Msg.tag === TAG_IMPORT_BLOCK) {
        const block6Input = blockToBlockInput(block6Msg.block);
        console.log(`[diag] block5 header hash: ${toHex(block5HeaderHash)}`);
        console.log(`[diag] block6 parent:      ${toHex(block6Input.header.parent)}`);
        console.log(`[diag] header hash match:   ${toHex(block5HeaderHash) === toHex(block6Input.header.parent)}`);
      }
    }

    // Run full STF pipeline for block 5
    const bs = stateToBlockState(state);
    const bi = blockToBlockInput(blockMsg.block);
    const result = await applyBlockStf(bs, bi);
    const postState = blockStateToState(result.postState, state);
    const postKvs = serializeState(postState);
    const postMap = new Map<string, { key: Uint8Array; value: Uint8Array }>();
    for (const [k, v] of postKvs) postMap.set(toHex(k), { key: k, value: v });

    const chNames: Record<number, string> = {
      1:'α', 2:'φ', 3:'β', 4:'γ', 5:'ψ', 6:'η', 7:'ι', 8:'κ', 9:'λ',
      10:'ρ', 11:'τ', 12:'χ', 13:'π', 14:'ϑ', 15:'ξ', 16:'θ', 255:'δ'
    };

    // Find changed chapters
    const changedKeys: string[] = [];
    for (const [keyHex, post] of postMap) {
      const pre = preMap.get(keyHex);
      if (!pre || toHex(pre.value) !== toHex(post.value)) {
        changedKeys.push(keyHex);
        const ch = post.key[0];
        const name = chNames[ch] ?? `ch${ch}`;
        console.log(`[diag] CHANGED ${name} (ch${ch}): ${pre?.value.length ?? 0}B → ${post.value.length}B`);
      }
    }

    // For each changed chapter, replace it with pre-state value and check root
    const postRoot = computeRoot(postKvs);
    console.log(`[diag] our root:      ${toHex(postRoot)}`);
    console.log(`[diag] expected root:  ${expectedRoot}`);

    for (const keyHex of changedKeys) {
      const pre = preMap.get(keyHex);
      if (!pre) continue;
      const ch = pre.key[0];
      const name = chNames[ch] ?? `ch${ch}`;
      // Replace this one chapter with pre-state value
      const testKvs = postKvs.map(([k, v]) => {
        if (toHex(k) === keyHex) return [k, pre.value] as [Uint8Array, Uint8Array];
        return [k, v] as [Uint8Array, Uint8Array];
      });
      const testRoot = computeRoot(testKvs);
      console.log(`[diag] revert ${name}: ${toHex(testRoot)} ${toHex(testRoot) === expectedRoot ? '✓ MATCH!' : ''}`);
    }

    // Try reverting each pair of chapters
    for (let i = 0; i < changedKeys.length; i++) {
      for (let j = i + 1; j < changedKeys.length; j++) {
        const pre_i = preMap.get(changedKeys[i]);
        const pre_j = preMap.get(changedKeys[j]);
        if (!pre_i || !pre_j) continue;
        const ch_i = pre_i.key[0], ch_j = pre_j.key[0];
        const testKvs = postKvs.map(([k, v]) => {
          const kh = toHex(k);
          if (kh === changedKeys[i]) return [k, pre_i.value] as [Uint8Array, Uint8Array];
          if (kh === changedKeys[j]) return [k, pre_j.value] as [Uint8Array, Uint8Array];
          return [k, v] as [Uint8Array, Uint8Array];
        });
        const testRoot = computeRoot(testKvs);
        if (toHex(testRoot) === expectedRoot) {
          console.log(`[diag] revert ${chNames[ch_i]}+${chNames[ch_j]}: MATCH! ✓`);
        }
      }
    }

    // Dump detailed values for the changed chapters
    for (const keyHex of changedKeys) {
      const post = postMap.get(keyHex)!;
      const pre = preMap.get(keyHex);
      const ch = post.key[0];
      const name = chNames[ch] ?? `ch${ch}`;

      if (ch === 10) { // ρ
        console.log(`[diag] ρ bytes (${post.value.length}B): ${toHex(post.value).slice(0, 100)}...`);
        if (pre) console.log(`[diag] ρ pre  (${pre.value.length}B): ${toHex(pre.value).slice(0, 100)}...`);
        // Show the raw flag bytes to verify structure
        let offset = 0;
        for (let c = 0; c < 2; c++) { // CORES_COUNT = 2
          if (offset < post.value.length) {
            const flag = post.value[offset];
            console.log(`[diag] ρ core ${c}: flag=0x${flag.toString(16).padStart(2,'0')} at offset ${offset}`);
            if (flag === 0x01) {
              // Skip to timeout (at end of report)
              // Just show first 20 bytes of report
              const reportStart = offset + 1;
              console.log(`[diag]   report start: ${toHex(post.value.slice(reportStart, reportStart + 20))}...`);
            }
            offset++; // move past flag
            // For non-null, we'd need to decode the full report to find next entry
            if (flag === 0x01) break; // Can't easily skip without decoding
          }
        }
      }

      if (ch === 13) { // π
        console.log(`[diag] π bytes (${post.value.length}B)`);
        if (pre) {
          const coresStart = 6 * 24 * 2; // 288
          // Dump vals_curr for each validator (post vs pre)
          for (let v = 0; v < 6; v++) {
            const off = v * 24;
            const preRec = {
              blocks: pre.value[off] | (pre.value[off+1] << 8) | (pre.value[off+2] << 16) | (pre.value[off+3] << 24),
              tickets: pre.value[off+4] | (pre.value[off+5] << 8) | (pre.value[off+6] << 16) | (pre.value[off+7] << 24),
              pre_images: pre.value[off+8] | (pre.value[off+9] << 8) | (pre.value[off+10] << 16) | (pre.value[off+11] << 24),
              pre_images_size: pre.value[off+12] | (pre.value[off+13] << 8) | (pre.value[off+14] << 16) | (pre.value[off+15] << 24),
              guarantees: pre.value[off+16] | (pre.value[off+17] << 8) | (pre.value[off+18] << 16) | (pre.value[off+19] << 24),
              assurances: pre.value[off+20] | (pre.value[off+21] << 8) | (pre.value[off+22] << 16) | (pre.value[off+23] << 24),
            };
            const postRec = {
              blocks: post.value[off] | (post.value[off+1] << 8) | (post.value[off+2] << 16) | (post.value[off+3] << 24),
              tickets: post.value[off+4] | (post.value[off+5] << 8) | (post.value[off+6] << 16) | (post.value[off+7] << 24),
              pre_images: post.value[off+8] | (post.value[off+9] << 8) | (post.value[off+10] << 16) | (post.value[off+11] << 24),
              pre_images_size: post.value[off+12] | (post.value[off+13] << 8) | (post.value[off+14] << 16) | (post.value[off+15] << 24),
              guarantees: post.value[off+16] | (post.value[off+17] << 8) | (post.value[off+18] << 16) | (post.value[off+19] << 24),
              assurances: post.value[off+20] | (post.value[off+21] << 8) | (post.value[off+22] << 16) | (post.value[off+23] << 24),
            };
            const changed = Object.entries(preRec).some(([k, v]) => v !== (postRec as any)[k]);
            if (changed) {
              console.log(`[diag] π vals_curr[${v}] pre:  b=${preRec.blocks} t=${preRec.tickets} p=${preRec.pre_images} ps=${preRec.pre_images_size} g=${preRec.guarantees} a=${preRec.assurances}`);
              console.log(`[diag] π vals_curr[${v}] post: b=${postRec.blocks} t=${postRec.tickets} p=${postRec.pre_images} ps=${postRec.pre_images_size} g=${postRec.guarantees} a=${postRec.assurances}`);
            }
          }
          // Dump cores+svc bytes
          console.log(`[diag] π cores+svc post (${post.value.length - coresStart}B): ${toHex(post.value.slice(coresStart))}`);
          console.log(`[diag] π cores+svc pre  (${pre.value.length - coresStart}B): ${toHex(pre.value.slice(coresStart))}`);
        }
        // Roundtrip test: serialize → deserialize → serialize → compare root
    {
      const { deserializeState: deser } = await import('../../state/serialization/deserialize');
      const rt1 = deser(postKvs);
      const rtKvs = serializeState(rt1);
      const rtRoot = computeRoot(rtKvs);
      console.log(`[diag] roundtrip root: ${toHex(rtRoot)} match=${toHex(rtRoot) === toHex(postRoot)}`);
      // Per-chapter check
      for (const [keyHex, post] of postMap) {
        const rtEntry = rtKvs.find(([k]) => toHex(k) === keyHex);
        if (!rtEntry) {
          console.log(`[diag] RT MISSING: ${keyHex.slice(0, 10)}`);
        } else if (toHex(rtEntry[1]) !== toHex(post.value)) {
          const ch = post.key[0];
          console.log(`[diag] RT DIFFER ch${ch} (${chNames[ch]}): ${post.value.length}B → ${rtEntry[1].length}B`);
          // Find first diff
          let diffAt = -1;
          for (let i = 0; i < Math.min(post.value.length, rtEntry[1].length); i++) {
            if (post.value[i] !== rtEntry[1][i]) { diffAt = i; break; }
          }
          console.log(`[diag] RT first diff at byte ${diffAt}`);
        }
      }
    }

    // Manually verify ρ encoding
    {
      const { ReportCodec } = await import('../../codecs/ReportCodec');
      const { PendingReportsCodec } = await import('../../state/serialization/codecs/PendingReportsCodec');
      const { u32 } = await import('scale-ts');

      // Get the actual rho from the post-state
      const postRho = postState.pendingReports as any[];
      console.log(`[diag] ρ entries: ${postRho.length} [${postRho.map((e: any) => e === null ? 'null' : `core=${(e.r ?? e.report)?.core_index}`).join(', ')}]`);

      // Encode ρ manually and compare with serialized
      const rhoKey = postKvs.find(([k]) => k[0] === 10);
      if (rhoKey) {
        const serializedRho = rhoKey[1];
        const manualRho = PendingReportsCodec.enc(postRho);
        console.log(`[diag] ρ serialized: ${serializedRho.length}B manual: ${manualRho.length}B match=${toHex(serializedRho) === toHex(manualRho)}`);

        if (toHex(serializedRho) !== toHex(manualRho)) {
          let diffAt = -1;
          for (let i = 0; i < Math.min(serializedRho.length, manualRho.length); i++) {
            if (serializedRho[i] !== manualRho[i]) { diffAt = i; break; }
          }
          console.log(`[diag] ρ first diff at byte ${diffAt}`);
        }
      }

      // Encode just core 1's report to check its structure
      for (let c = 0; c < postRho.length; c++) {
        const entry = postRho[c];
        if (entry && (entry.r || entry.report)) {
          const report = entry.r ?? entry.report;
          const timeout = entry.t ?? entry.timeout;
          const encoded = ReportCodec.enc(report);
          console.log(`[diag] ρ[${c}] report encoded: ${encoded.length}B timeout=${timeout}`);
        }
      }
    }

    // Verify what the Reports STF actually produced for ρ
    {
      const rhoFromSTF = result.postState.rho ?? result.postState.avail_assignments;
      if (rhoFromSTF) {
        for (let c = 0; c < rhoFromSTF.length; c++) {
          const e = rhoFromSTF[c] as any;
          if (e) {
            const report = e.r ?? e.report;
            const timeout = e.t ?? e.timeout;
            console.log(`[diag] STF ρ[${c}]: timeout=${timeout} core=${report?.core_index} results=${report?.results?.length}`);
          } else {
            console.log(`[diag] STF ρ[${c}]: null`);
          }
        }
      }
    }

    // Also dump what our STF computed for cores_statistics and services_statistics
        const coreStats = result.postState.cores_statistics;
        if (coreStats) {
          for (let c = 0; c < coreStats.length; c++) {
            const cs = coreStats[c];
            if (cs) console.log(`[diag] cores_stats[${c}]: da=${cs.da_load} pop=${cs.popularity} imp=${cs.imports} ec=${cs.extrinsic_count} es=${cs.extrinsic_size} exp=${cs.exports} bs=${cs.bundle_size} gas=${cs.gas_used}`);
          }
        }
        const svcStats = result.postState.services_statistics;
        if (svcStats) {
          for (const s of svcStats) {
            console.log(`[diag] svc_stats[${s.id}]: pc=${s.record.provided_count} ps=${s.record.provided_size} rc=${s.record.refinement_count} rg=${s.record.refinement_gas_used} imp=${s.record.imports} ec=${s.record.extrinsic_count} es=${s.record.extrinsic_size} exp=${s.record.exports} ac=${s.record.accumulate_count} ag=${s.record.accumulate_gas_used}`);
          }
        }
      }

      if (ch === 3) { // β
        console.log(`[diag] β bytes (${post.value.length}B)`);
        if (pre) {
          let diffAt = -1;
          for (let i = 0; i < Math.min(pre.value.length, post.value.length); i++) {
            if (pre.value[i] !== post.value[i]) { diffAt = i; break; }
          }
          console.log(`[diag] β first diff at byte ${diffAt}`);
        }
      }
    }
  }, 120000);
});
