/**
 * Run a single trace block through the pipeline and compare.
 * Usage: bun run src/__tests__/fuzzer/runTraceBlock.ts <trace_path>
 */
// Polyfill structuredClone for bun (handles Uint8Array views with shared buffers)
// Uses recursive clone with cycle detection and stack depth limit
const _origClone = globalThis.structuredClone;
globalThis.structuredClone = function safeStructuredClone(obj: any): any {
  try { return _origClone(obj); } catch {
    const seen = new WeakMap();
    function clone(o: any): any {
      if (o === null || o === undefined) return o;
      if (typeof o !== 'object') return o; // covers bigint, number, string, boolean
      // Detect typed arrays: Uint8Array, Buffer, or any ArrayBufferView
      if (o instanceof Uint8Array || ArrayBuffer.isView(o)
        || (typeof Buffer !== 'undefined' && Buffer.isBuffer(o))
        || (o.buffer instanceof ArrayBuffer && typeof o.byteOffset === 'number')) {
        try {
          const u = new Uint8Array(o.buffer, o.byteOffset, o.byteLength);
          const copy = new Uint8Array(u.length);
          copy.set(u);
          return copy;
        } catch {
          // Last resort: iterate
          const len = o.length ?? o.byteLength ?? 0;
          const copy = new Uint8Array(len);
          for (let i = 0; i < len; i++) copy[i] = o[i];
          return copy;
        }
      }
      if (o instanceof ArrayBuffer) return o.slice(0);
      if (o instanceof Date) return new Date(o);
      if (seen.has(o)) return seen.get(o);
      if (Array.isArray(o)) {
        const arr: any[] = [];
        seen.set(o, arr);
        for (let i = 0; i < o.length; i++) arr.push(clone(o[i]));
        return arr;
      }
      if (o instanceof Map) {
        const m = new Map();
        seen.set(o, m);
        for (const [k, v] of o) m.set(clone(k), clone(v));
        return m;
      }
      if (o instanceof Set) {
        const s = new Set();
        seen.set(o, s);
        for (const v of o) s.add(clone(v));
        return s;
      }
      const r: any = {};
      seen.set(o, r);
      for (const key in o) {
        if (Object.prototype.hasOwnProperty.call(o, key)) r[key] = clone(o[key]);
      }
      return r;
    }
    return clone(obj);
  }
} as typeof structuredClone;

import * as fs from 'fs';
import { deserializeState } from '../../state/serialization/deserialize';
import { serializeState } from '../../state/serialization/chapters';
import { stateToBlockState, blockStateToState, blockToBlockInput } from '../../fuzzer/stateConvert';
import { toHex } from '../../utils';
import { hexStringToBytes, deepConvertHexToBytes } from '../../codecs/utils';
import { applyBlockStf } from '../../stf/applyBlockStf';
import { StatisticsCodec } from '../../stf/statistics/codecs/StatisticsCodec';
import { CoresStatisticsCodec } from '../../codecs/CoresStatisticsCodec';
import { ServicesStatisticsCodec } from '../../codecs/ServicesStatisticsCodec';
import { decodeWithBytesUsed } from '../../codecs';

const TRACE = process.argv[2] || 'external/jam-conformance/fuzz-reports/0.7.2/traces/1766242639/00000029.json';

function convertBlock(rawBlock: any) {
  const block = deepConvertHexToBytes(rawBlock);
  block.header.slot = Number(block.header.slot);
  block.header.author_index = Number(block.header.author_index);
  if (block.extrinsic?.assurances) for (const a of block.extrinsic.assurances) a.validator_index = Number(a.validator_index);
  if (block.extrinsic?.guarantees) {
    for (const g of block.extrinsic.guarantees) {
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
  }
  return block;
}

async function main() {
  console.log(`Trace: ${TRACE}`);
  const trace = JSON.parse(fs.readFileSync(TRACE, 'utf8'));
  const preKvs: [Uint8Array, Uint8Array][] = trace.pre_state.keyvals.map((kv: any) => [hexStringToBytes(kv.key), hexStringToBytes(kv.value)]);
  const state = deserializeState(preKvs);
  const block = convertBlock(trace.block);
  const bs = stateToBlockState(state);
  const bi = blockToBlockInput(block);

  console.log(`Slot: ${block.header.slot}, Guarantees: ${block.extrinsic?.guarantees?.length ?? 0}, Assurances: ${block.extrinsic?.assurances?.length ?? 0}`);

  try {
    const t0 = Date.now();
    const { postState } = await applyBlockStf(bs, bi);
    console.log(`Pipeline took ${Date.now() - t0}ms`);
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
      if (toHex(ourVal) !== refVal) {
        fail++;
        const ch = parseInt(key.slice(2, 4), 16);
        const names: Record<number, string> = {3:'β',10:'ρ',13:'π',15:'χ'};
        const ourBytes = hexStringToBytes(toHex(ourVal));
        const refBytes = hexStringToBytes(refVal);
        let firstDiff = -1;
        for (let i = 0; i < Math.max(ourBytes.length, refBytes.length); i++) {
          if ((ourBytes[i] ?? -1) !== (refBytes[i] ?? -1)) { firstDiff = i; break; }
        }
        console.log(`DIFF: ${names[ch]||`ch=0x${ch.toString(16)}`} diff@${firstDiff} our=${ourBytes.length}B ref=${refBytes.length}B`);
        if (ch === 13) {
          // Decode π details
          let oO = 0, rO = 0;
          const { bytesUsed: oFU } = decodeWithBytesUsed(StatisticsCodec, ourBytes); oO += oFU;
          const { bytesUsed: rFU } = decodeWithBytesUsed(StatisticsCodec, refBytes); rO += rFU;
          const { value: oC, bytesUsed: oCU } = decodeWithBytesUsed(CoresStatisticsCodec, ourBytes.slice(oO)); oO += oCU;
          const { value: rC, bytesUsed: rCU } = decodeWithBytesUsed(CoresStatisticsCodec, refBytes.slice(rO)); rO += rCU;
          for (let c = 0; c < Math.max(oC.length, rC.length); c++) {
            const o = oC[c], r = rC[c]; if (!o || !r) continue;
            for (const k of Object.keys(o)) if (String((o as any)[k]) !== String((r as any)[k])) console.log(`  π.cores[${c}].${k}: ${(o as any)[k]} vs ${(r as any)[k]}`);
          }
          const { value: oS } = decodeWithBytesUsed(ServicesStatisticsCodec, ourBytes.slice(oO));
          const { value: rS } = decodeWithBytesUsed(ServicesStatisticsCodec, refBytes.slice(rO));
          const rMap = new Map(rS.map((s: any) => [s.id, s.record]));
          for (const s of oS) {
            const r = rMap.get(s.id); if (!r) { console.log(`  π.svcs[${s.id}]: EXTRA`); continue; }
            for (const k of Object.keys(s.record)) if (String((s.record as any)[k]) !== String((r as any)[k])) console.log(`  π.svcs[${s.id}].${k}: ${(s.record as any)[k]} vs ${(r as any)[k]}`);
          }
          for (const s of rS) if (!oS.find((o: any) => o.id === s.id)) console.log(`  π.svcs[${s.id}]: MISSING`);
        }
      } else pass++;
    }
    for (const [key] of ourMap) if (!refMap.has(key)) { console.log(`EXTRA: ${key.slice(0,8)}`); fail++; }
    console.log(`\nResult: ${pass} pass, ${fail} fail`);
  } catch (e: any) {
    console.log(`ERROR: ${e.message.slice(0, 200)}`);
    console.log(e.stack?.slice(0, 500));
  }
}

main().catch(console.error);
