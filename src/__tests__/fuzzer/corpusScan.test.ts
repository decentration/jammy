/**
 * Comprehensive corpus scan: run every valid (state-changing) trace block
 * through the pipeline, compare root, and categorize failures by chapter.
 * Writes results incrementally to /tmp/corpusScan.txt so progress can be monitored.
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
import { hexStringToBytes, deepConvertHexToBytes } from '../../codecs/utils';

const TRACES_DIR = path.join(__dirname, '../../../external/jam-conformance/fuzz-reports/0.7.2/traces');
const SLICE = process.env.SCAN_SLICE || '';            // e.g. "0/8" => shard 0 of 8
const OUT = process.env.SCAN_OUT || '/tmp/corpusScan.txt';

// Chapter IDs per our (GP-D.2-correct) ChapterID enum — NOT the old mislabeled map.
// Verified against fuzzer traces: 6=η(entropy, key 0x06), 7=ι(validators-next, key 0x07).
const CHNAMES: Record<number, string> = {1:'α',2:'φ',3:'β',4:'γ',5:'ψ',6:'η',7:'ι',8:'κ',9:'λ',10:'ρ',11:'τ',12:'χ',13:'π',14:'ϑ',15:'ξ',16:'θ',255:'C3'};

function computeRoot(kvs: [Uint8Array, Uint8Array][]): string {
  const kvs32 = kvs.map(([k, v]) => { const key32 = new Uint8Array(32); key32.set(k); return [key32, v] as [Uint8Array, Uint8Array]; });
  return toHex(buildTrieRoot(createMemTrieDB(), kvs32));
}

function convertBlock(rawBlock: any): any {
  const block = deepConvertHexToBytes(rawBlock);
  block.header.slot = Number(block.header.slot);
  block.header.author_index = Number(block.header.author_index);
  if (block.extrinsic?.guarantees) for (const g of block.extrinsic.guarantees) {
    g.slot = Number(g.slot);
    if (g.report) {
      g.report.core_index = Number(g.report.core_index);
      g.report.package_spec.length = Number(g.report.package_spec.length);
      g.report.package_spec.exports_count = Number(g.report.package_spec.exports_count);
      g.report.auth_gas_used = BigInt(g.report.auth_gas_used ?? 0);
      for (const r of g.report.results ?? []) { r.service_id = Number(r.service_id); r.accumulate_gas = BigInt(r.accumulate_gas ?? 0); }
    }
    for (const s of g.signatures ?? []) s.validator_index = Number(s.validator_index);
  }
  if (block.extrinsic?.assurances) for (const a of block.extrinsic.assurances) a.validator_index = Number(a.validator_index);
  return block;
}

function chapterOf(key: string): string {
  const kb = hexStringToBytes(key);
  // global state keys: first byte is chapter (1-15), rest zero in bytes 1..3 area
  const ch = kb[0];
  // C3 service keys have nonzero interleaved bytes — detect by checking bytes 1,3 nonzero or ch>15
  if (ch >= 1 && ch <= 16 && kb[1] === 0 && kb[2] === 0 && kb[3] === 0) return CHNAMES[ch] || `ch${ch}`;
  return 'C3';
}

describe('corpus scan', () => {
  let traceDirs = fs.readdirSync(TRACES_DIR).filter(d => fs.statSync(path.join(TRACES_DIR, d)).isDirectory()).sort();
  if (process.env.SCAN_DIRS) {
    const only = new Set(process.env.SCAN_DIRS.split(','));
    traceDirs = traceDirs.filter(d => only.has(d));
  }
  if (SLICE) {
    const [shard, total] = SLICE.split('/').map(Number);
    traceDirs = traceDirs.filter((_, i) => i % total === shard);
  }

  it('scans all valid blocks', async () => {
    const { applyBlockStf } = require('../../stf/applyBlockStf');
    fs.writeFileSync(OUT, `Corpus scan start: ${traceDirs.length} dirs\n`);
    let pass = 0, fail = 0, noop = 0, err = 0, preFail = 0;
    const failCats: Record<string, number> = {};

    for (const traceDir of traceDirs) {
      const dirPath = path.join(TRACES_DIR, traceDir);
      const files = fs.readdirSync(dirPath).filter(f => /^\d+\.json$/.test(f)).sort();
      for (const file of files) {
        const trace = JSON.parse(fs.readFileSync(path.join(dirPath, file), 'utf8'));
        if (!trace.pre_state || !trace.post_state) continue;
        if (trace.pre_state.state_root === trace.post_state.state_root) { noop++; continue; }
        // Optional fast-measurement guard: skip very high-slot traces (deep-fuzz PRNG-bulk
        // failures that now run services to full multi-million gas and dominate wall-clock).
        if (process.env.SCAN_MAX_SLOT) {
          const sl = Number(trace.block?.header?.slot ?? 0);
          if (sl > Number(process.env.SCAN_MAX_SLOT)) { (globalThis as any).__skipped = ((globalThis as any).__skipped ?? 0) + 1; continue; }
        }

        const preKvs: [Uint8Array, Uint8Array][] = trace.pre_state.keyvals.map((kv: any) => [hexStringToBytes(kv.key), hexStringToBytes(kv.value)]);
        let state: any;
        try { state = deserializeState(preKvs); } catch (e: any) { err++; fs.appendFileSync(OUT, `DESER-ERR ${traceDir}/${file}: ${e.message.slice(0,80)}\n`); continue; }
        const block = convertBlock(trace.block);
        const bi = blockToBlockInput(block);

        const preRoot = computeRoot(serializeState(state));
        if (preRoot !== trace.pre_state.state_root) { preFail++; fs.appendFileSync(OUT, `PRE-MISMATCH ${traceDir}/${file} slot=${block.header.slot}\n`); continue; }

        const bs = stateToBlockState(state);
        try {
          const { postState } = await applyBlockStf(bs, bi);
          const postState2 = blockStateToState(postState, state);
          const ourKvs = serializeState(postState2);
          const ourRoot = computeRoot(ourKvs);
          if (ourRoot === trace.post_state.state_root) { pass++; continue; }

          fail++;
          // categorize diff chapters
          const refKvs = new Map<string, string>();
          for (const kv of trace.post_state.keyvals) refKvs.set(kv.key, kv.value);
          const ourMap = new Map<string, string>();
          for (const [k, v] of ourKvs) ourMap.set(toHex(k), toHex(v));
          const chs = new Set<string>();
          for (const [rk, rv] of refKvs) { const ov = ourMap.get(rk); if (ov === undefined || ov !== rv) chs.add(chapterOf(rk)); }
          for (const [ok] of ourMap) if (!refKvs.has(ok)) chs.add(chapterOf(ok));
          const cat = [...chs].sort().join('+');
          failCats[cat] = (failCats[cat] || 0) + 1;
          fs.appendFileSync(OUT, `FAIL ${traceDir}/${file} slot=${block.header.slot} chapters=[${cat}] our=${ourKvs.length} ref=${trace.post_state.keyvals.length}\n`);
        } catch (e: any) {
          err++;
          fs.appendFileSync(OUT, `ERR ${traceDir}/${file} slot=${block.header.slot}: ${e.message.slice(0,80)}\n`);
        }
      }
      fs.appendFileSync(OUT, `[progress] after ${traceDir}: pass=${pass} fail=${fail} err=${err} noop=${noop}\n`);
    }
    const summary = `\n=== SUMMARY ===\npass=${pass} fail=${fail} err=${err} noop=${noop} preFail=${preFail}\nFail categories:\n` +
      Object.entries(failCats).sort((a,b)=>b[1]-a[1]).map(([c,n])=>`  ${c}: ${n}`).join('\n') + '\n';
    fs.appendFileSync(OUT, summary);
    console.log(summary);
  }, 3000000);
});
