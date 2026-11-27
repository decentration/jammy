import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { NONE } from "../../consts";
import { finish } from "../../helpers";
import { HostCallHandler } from "../../types";
import { getMergedXs } from "./helpers";

// query handler (ΩQ) — selector 22
export const queryHandler: HostCallHandler = (s, _id, env) => {
  const off = Number(s.registers[7]); // (o)
  const z = Number(s.registers[8]);   // (z)

  // GP ΩQ: h = µ[o..o+32] if ⊆ Vµ else ∇ → ☇ (hard fault, not lazy-map)
  if (checkAccess(s.context!.pageTable, off, 32, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "query-hash-oob" } }, ok: true };
  }
  const { bytes: h, state: s1 } = readBytes(s, off, 32);
  if (!h) return { state: s1, ok: true }; // propagate page fault from readBytes

  const xs = getMergedXs(env);
  if (!xs) return finish(s1, NONE);

  const hHex  = Buffer.from(h).toString("hex");
  const bytes = xs.ledger?.get(hHex)?.get(z);

  // Resolve the timeslot sequence a_l[(h, z)] as a list of numbers.
  // Structured (conformance) path: in-memory ledger stores timeslots as u64s.
  // Fuzzer raw-C3 path: ledger is empty; fall back to env.queryAvailability which
  // forward-computes the trie key and decodes the serialized (u32) timeslots.
  let timeslots: number[] | undefined;
  if (bytes) {
    const n = bytes.length >>> 3; // number of u64s present
    timeslots = [];
    for (let i = 0; i < n; i++) {
      let v = 0n;
      for (let b = 0; b < 8; b++) v |= BigInt(bytes[i * 8 + b]) << BigInt(8 * b);
      timeslots.push(Number(v));
    }
  } else if (env.queryAvailability) {
    timeslots = env.queryAvailability(h, z);
  }

  if (process.env.JAM_DEBUG_QUERY === "1") {
    console.log(`[query] hash=${hHex.slice(0,16)} z=${z} ledgerHit=${!!bytes} timeslots=${timeslots ? JSON.stringify(timeslots) : 'none'}`);
  }

  if (timeslots === undefined) {
    const r = s1.registers.slice();
    r[7] = NONE;
    r[8] = 0n;
    return { state: { ...s1, registers: r }, ok: true };
  }

  // Encode per ΩQ: r7 = count + (t0 << 32); r8 packs t1 (low) and t2 (high).
  const t = (i: number) => BigInt(timeslots![i] ?? 0);
  const regs = s1.registers.slice();
  switch (timeslots.length) {
    case 0:
      regs[7] = 0n;
      regs[8] = 0n;
      break;
    case 1:
      regs[7] = 1n + (t(0) << 32n);
      regs[8] = 0n;
      break;
    case 2:
      regs[7] = 2n + (t(0) << 32n);
      regs[8] = t(1);
      break;
    default:
      regs[7] = 3n + (t(0) << 32n);
      regs[8] = t(1) + (t(2) << 32n);
  }
  return { state: { ...s1, registers: regs }, ok: true };
};
