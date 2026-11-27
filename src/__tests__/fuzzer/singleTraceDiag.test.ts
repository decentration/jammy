/**
 * Diagnostic test for a single trace block — shows detailed diffs.
 */
import * as fs from 'fs';
import { describe, it } from '@jest/globals';
import { deserializeState } from '../../state/serialization/deserialize';
import { serializeState } from '../../state/serialization/chapters';
import { stateToBlockState, blockStateToState, blockToBlockInput } from '../../fuzzer/stateConvert';
import { toHex } from '../../utils';
import { hexStringToBytes, deepConvertHexToBytes } from '../../codecs/utils';
import { StatisticsCodec } from '../../stf/statistics/codecs/StatisticsCodec';
import { CoresStatisticsCodec } from '../../codecs/CoresStatisticsCodec';
import { ServicesStatisticsCodec } from '../../codecs/ServicesStatisticsCodec';
import { decodeWithBytesUsed } from '../../codecs';

const TRACE = process.env.TRACE_FILE || 'external/jam-conformance/fuzz-reports/0.7.2/traces/1766242639/00000029.json';

function convertBlock(rawBlock: any) {
  const block = deepConvertHexToBytes(rawBlock);
  block.header.slot = Number(block.header.slot);
  block.header.author_index = Number(block.header.author_index);
  if (block.extrinsic?.assurances) {
    for (const a of block.extrinsic.assurances) a.validator_index = Number(a.validator_index);
  }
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
      for (const s of g.signatures ?? []) s.validator_index = Number(s.validator_index);
    }
  }
  return block;
}

describe('single trace diagnostic', () => {
  it('runs trace and shows diffs', async () => {
    console.log(`Trace: ${TRACE}`);
    const { applyBlockStf } = require('../../stf/applyBlockStf');

    const trace = JSON.parse(fs.readFileSync(TRACE, 'utf8'));
    const preKvs: [Uint8Array, Uint8Array][] = trace.pre_state.keyvals.map((kv: any) => [
      hexStringToBytes(kv.key), hexStringToBytes(kv.value),
    ]);
    const state = deserializeState(preKvs);
    const block = convertBlock(trace.block);
    const bs = stateToBlockState(state);
    const bi = blockToBlockInput(block);

    console.log('Slot:', block.header.slot, 'Author:', block.header.author_index);
    console.log('Guarantees:', block.extrinsic?.guarantees?.length ?? 0);
    console.log('Assurances:', block.extrinsic?.assurances?.length ?? 0);

    if (block.extrinsic?.guarantees) {
      for (const g of block.extrinsic.guarantees) {
        console.log(`  Guarantee on core ${g.report.core_index}: ${g.report.results.length} results`);
        for (const r of g.report.results) {
          const gasStr = String(r.accumulate_gas);
          const resultType = r.result?.ok ? `ok(${r.result.ok.length}B)` : 'err';
          console.log(`    svc=${r.service_id} gas=${gasStr} result=${resultType}`);
        }
      }
    }

    try {
      const { postState } = await applyBlockStf(bs, bi);
      const postState2 = blockStateToState(postState, state);
      const ourKvs = serializeState(postState2);

      const ourMap = new Map<string, Uint8Array>();
      for (const [k, v] of ourKvs) ourMap.set(toHex(k), v);
      const refMap = new Map<string, string>();
      for (const kv of trace.post_state.keyvals) refMap.set(kv.key, kv.value);

      let pass = 0, fail = 0;
      for (const [key, refVal] of refMap) {
        const ourVal = ourMap.get(key);
        if (!ourVal) { console.log(`MISSING: ${key.slice(0, 8)}`); fail++; continue; }
        const ourHex = toHex(ourVal);
        if (ourHex !== refVal) {
          fail++;
          const ourBytes = hexStringToBytes(ourHex);
          const refBytes = hexStringToBytes(refVal);
          let firstDiff = -1;
          for (let i = 0; i < Math.max(ourBytes.length, refBytes.length); i++) {
            if ((ourBytes[i] ?? -1) !== (refBytes[i] ?? -1)) { firstDiff = i; break; }
          }
          const ch = parseInt(key.slice(2, 4), 16);
          const names: Record<number, string> = {1:'α',2:'φ',3:'β',4:'γ',5:'ψ',6:'η',7:'ι',8:'κ',9:'λ',10:'ρ',11:'τ',12:'χ',13:'π',14:'ϑ',15:'ξ',16:'θ'};
          console.log(`DIFF: ${names[ch]||`ch=${ch}`} key=${key.slice(0,10)} diff@${firstDiff} our=${ourBytes.length}B ref=${refBytes.length}B`);
          if (ourBytes.length <= 128 && refBytes.length <= 128) {
            console.log(`  fullkey=${key}`);
            console.log(`  our=${ourHex}`);
            console.log(`  ref=${refVal}`);
          }

          if (ch === 13) {
            // Decode π
            let oOff = 0, rOff = 0;
            const { value: oFlat, bytesUsed: oFU } = decodeWithBytesUsed(StatisticsCodec, ourBytes);
            const { value: rFlat, bytesUsed: rFU } = decodeWithBytesUsed(StatisticsCodec, refBytes);
            oOff += oFU; rOff += rFU;
            const dumpVals = (label: string, o: any, r: any) => {
              if (!Array.isArray(o) || !Array.isArray(r)) return;
              for (let v = 0; v < Math.max(o.length, r.length); v++) {
                if (!o[v] || !r[v]) continue;
                for (const k of Object.keys(o[v])) {
                  if (String(o[v][k]) !== String(r[v][k]))
                    console.log(`  π.${label}[${v}].${k}: ${o[v][k]} vs ${r[v][k]}`);
                }
              }
            };
            dumpVals("vals_curr", (oFlat as any).vals_curr_stats, (rFlat as any).vals_curr_stats);
            dumpVals("vals_last", (oFlat as any).vals_last_stats, (rFlat as any).vals_last_stats);
            const { value: oCores, bytesUsed: oCU } = decodeWithBytesUsed(CoresStatisticsCodec, ourBytes.slice(oOff));
            const { value: rCores, bytesUsed: rCU } = decodeWithBytesUsed(CoresStatisticsCodec, refBytes.slice(rOff));
            oOff += oCU; rOff += rCU;
            for (let c = 0; c < Math.max(oCores.length, rCores.length); c++) {
              const o = oCores[c]; const r = rCores[c]; if (!o || !r) continue;
              for (const k of Object.keys(o)) {
                if (String((o as any)[k]) !== String((r as any)[k]))
                  console.log(`  π.cores[${c}].${k}: ${(o as any)[k]} vs ${(r as any)[k]}`);
              }
            }
            const { value: oSvcs } = decodeWithBytesUsed(ServicesStatisticsCodec, ourBytes.slice(oOff));
            const { value: rSvcs } = decodeWithBytesUsed(ServicesStatisticsCodec, refBytes.slice(rOff));
            const rSvcMap = new Map(rSvcs.map((s: any) => [s.id, s.record]));
            for (const s of oSvcs) {
              const r = rSvcMap.get(s.id);
              if (!r) { console.log(`  π.svcs[${s.id}]: EXTRA`); continue; }
              for (const k of Object.keys(s.record)) {
                if (String((s.record as any)[k]) !== String((r as any)[k]))
                  console.log(`  π.svcs[${s.id}].${k}: ${(s.record as any)[k]} vs ${(r as any)[k]}`);
              }
            }
            for (const s of rSvcs) {
              if (!oSvcs.find((o: any) => o.id === s.id)) console.log(`  π.svcs[${s.id}]: MISSING`);
            }
          }
        } else {
          pass++;
        }
      }
      for (const [key, v] of ourMap) {
        if (!refMap.has(key)) { console.log(`EXTRA: ${key} val=${toHex(v)}`); fail++; }
      }
      console.log(`\nResult: ${pass} pass, ${fail} fail`);
    } catch (e: any) {
      console.log(`ERROR: ${e.message.slice(0, 200)}`);
    }
  }, 600000);
});
