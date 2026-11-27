/**
 * Process fuzz-report traces through our pipeline and compare
 * each KV entry with the reference post_state.
 * Identifies exactly which entries our pipeline computes incorrectly.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it } from '@jest/globals';
import { deserializeState } from '../../state/serialization/deserialize';
import { serializeState } from '../../state/serialization/chapters';
import { stateToBlockState, blockStateToState, blockToBlockInput } from '../../fuzzer/stateConvert';
import { buildTrieRoot } from '../../state/trie/builder';
import { createMemTrieDB } from '../../state/trie/mem_store';
import { toHex } from '../../utils';
import { hexStringToBytes } from '../../codecs/utils';
import { deepConvertHexToBytes } from '../../codecs/utils';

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
  return toHex(buildTrieRoot(createMemTrieDB(), kvs32));
}

function convertBlock(rawBlock: any): any {
  const block = deepConvertHexToBytes(rawBlock);
  // Ensure numeric fields stay numeric after hex conversion
  block.header.slot = Number(block.header.slot);
  block.header.author_index = Number(block.header.author_index);
  if (block.extrinsic?.guarantees) {
    for (const g of block.extrinsic.guarantees) {
      g.slot = Number(g.slot);
      if (g.report) {
        g.report.core_index = Number(g.report.core_index);
        g.report.package_spec.length = Number(g.report.package_spec.length);
        g.report.package_spec.exports_count = Number(g.report.package_spec.exports_count);
        g.report.auth_gas_used = BigInt(g.report.auth_gas_used ?? 0);
        for (const r of g.report.results ?? []) {
          r.service_id = Number(r.service_id);
          r.accumulate_gas = BigInt(r.accumulate_gas ?? 0);
        }
      }
      for (const s of g.signatures ?? []) {
        s.validator_index = Number(s.validator_index);
      }
    }
  }
  if (block.extrinsic?.assurances) {
    for (const a of block.extrinsic.assurances) {
      a.validator_index = Number(a.validator_index);
    }
  }
  return block;
}

describe('Trace diff — pass 10 valid blocks', () => {
  const traceDirs = fs.readdirSync(TRACES_DIR).filter(d =>
    fs.statSync(path.join(TRACES_DIR, d)).isDirectory()
  ).sort();

  let passCount = 0;
  let failCount = 0;
  const TARGET = 500; // run all valid blocks

  it('processes trace blocks until 10 pass or a failure is found', async () => {
    const { applyBlockStf } = require('../../stf/applyBlockStf');

    outer:
    for (const traceDir of traceDirs) {
      const dirPath = path.join(TRACES_DIR, traceDir);
      const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.json')).sort();

      for (const file of files) {
        if (passCount >= TARGET) break outer;

        const trace = JSON.parse(fs.readFileSync(path.join(dirPath, file), 'utf8'));
        if (!trace.pre_state || !trace.post_state) continue;

        // Skip disputed/invalid blocks (state unchanged)
        if (trace.pre_state.state_root === trace.post_state.state_root) continue;

        // Load pre-state from trace
        const preKvs: [Uint8Array, Uint8Array][] = trace.pre_state.keyvals.map((kv: any) => [
          hexStringToBytes(kv.key),
          hexStringToBytes(kv.value),
        ]);
        const state = deserializeState(preKvs);

        // Convert block
        const block = convertBlock(trace.block);
        const bi = blockToBlockInput(block);

        // Verify pre-state
        const preRoot = computeRoot(serializeState(state));
        if (preRoot !== trace.pre_state.state_root) {
          console.log(`✗ ${traceDir}/${file}: PRE-STATE MISMATCH ours=${preRoot.slice(0,20)} ref=${trace.pre_state.state_root.slice(0,20)}`);
          failCount++;
          continue;
        }

        // Run pipeline
        const bs = stateToBlockState(state);
        try {
          const { postState } = await applyBlockStf(bs, bi);
          const postState2 = blockStateToState(postState, state);
          const ourKvs = serializeState(postState2);
          const ourRoot = computeRoot(ourKvs);
          const refRoot = trace.post_state.state_root;

          if (ourRoot === refRoot) {
            passCount++;
            console.log(`✓ ${traceDir}/${file} (slot=${block.header.slot}) [${passCount}/${TARGET}]`);
          } else {
            failCount++;
            console.log(`✗ ${traceDir}/${file} (slot=${block.header.slot}) entries=${ourKvs.length}/${trace.post_state.keyvals.length}`);

            // Diff entries
            const refKvs = new Map<string, string>();
            for (const kv of trace.post_state.keyvals) refKvs.set(kv.key, kv.value);
            const ourMap = new Map<string, string>();
            for (const [k, v] of ourKvs) ourMap.set(toHex(k), toHex(v));

            for (const [refKey, refVal] of refKvs) {
              const ourVal = ourMap.get(refKey);
              if (!ourVal) {
                const kb = hexStringToBytes(refKey);
                const svc = kb[0] | (kb[2] << 8) | (kb[4] << 16) | (kb[6] << 24);
                console.log(`  MISSING: ${refKey.slice(0, 30)}... svc=${svc} ref=${(refVal.length-2)/2}B`);
              } else if (ourVal !== refVal) {
                const ch = parseInt(refKey.slice(2, 4), 16);
                const ourLen = (ourVal.length - 2) / 2;
                const refLen = (refVal.length - 2) / 2;
                console.log(`  DIFF ch=${ch.toString(16).padStart(2,'0')}: ${refKey.slice(0, 24)}... ours=${ourLen}B ref=${refLen}B`);
              }
            }
            for (const [ourKey] of ourMap) {
              if (!refKvs.has(ourKey)) {
                console.log(`  EXTRA: ${ourKey.slice(0, 30)}...`);
              }
            }
            continue; // Continue to see all failures
          }
        } catch (e: any) {
          failCount++;
          console.log(`✗ ${traceDir}/${file}: ERROR ${e.message.slice(0, 100)}`);
          // Continue to next block instead of stopping — PVM errors are separate from pipeline bugs
          continue;
        }
      }
    }

    console.log(`\nResult: ${passCount} passed, ${failCount} failed`);
  }, 1200000);
});
