import { readBytes, writeBytes }      from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType }             from "../../../types";
import { NONE, WHO, WILDCARD }                  from "../../consts";
import { finish }                     from "../../helpers";
import { HostCallHandler }            from "../../types";
import { getMergedXs, getStagedOnly } from "../accumulate/helpers";

// LOOKUP (ΩL) — selector 1
export const lookupHandler: HostCallHandler = (s, _id, env) => {
  const req = BigInt.asUintN(64, s.registers[7]); // service index (s)
  const hOff   = Number(s.registers[8]); // output offset of the hash to lookup
  const dest   = Number(s.registers[9]); // dest memory offset to copy preimage to
  const fOff   = Number(s.registers[10]); // offset into found preimage
  let len      = Number(s.registers[11]); // number of  bytes to copy from the preimage

  // GP ΩL: h = µ[h..h+32] if ⊆ Vµ else ∇; v=∇ → ☇.
  if (checkAccess(s.context!.pageTable, hOff, 32, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "lookup-hash-oob" } }, ok: true };
  }
  const { bytes: hashBytes, state: s1 } = readBytes(s, hOff, 32);
  if (!hashBytes) return { state: s1, ok: true }; // propagate page fault
  
  const xsId   = env.acc?.allocator?.env?.currentServiceId;
  const target = (req === WILDCARD ? xsId : req);



  let accountExists = false;
  if (target === undefined) {
    accountExists = false;
  } else if (req === WILDCARD) {
    // wildcard => xs
    accountExists = !!getMergedXs(env);   // merged (staged over committed)
  } else {
    // explicit id => staged-only during accumulate
    accountExists = !!getStagedOnly(env, req);
  }

  if (!accountExists) return finish(s1, NONE);  // if a is missing then NONE

  let value = env.lookupPreimage?.(hashBytes, target === undefined ? undefined : BigInt(target));
  if (!value) return finish(s1, NONE); // if ap[...] is missing then NONE
  if (!(value instanceof Uint8Array)) value = new Uint8Array(value);

  if (process.env.JAM_DEBUG_LOOKUP === "1") {
    console.log(`[lookup] pc=${s.pc} req=${req === WILDCARD ? "WILD" : req} dest=0x${dest.toString(16)} fOff=${fOff} len=${len} vLen=${value.length}`);
  }
  const vLength = value.length;
  const f  = Math.min(fOff, vLength);
  // B.8: copy min(fz, |v| - fo) bytes. When fz=0, query-only (no copy).
  const copyLen = Math.min(len, vLength - f);
  const slice = value.subarray(f, f + copyLen);

  let s2 = s1;
  if (copyLen > 0) {
    // GP ΩL: N(o..o+l) ⊄ V*µ → ☇.
    if (checkAccess(s1.context!.pageTable, dest, copyLen, true) !== undefined) {
      return { state: { ...s1, exit: { type: ExitReasonType.Panic, detail: "lookup-dest-oob" } }, ok: true };
    }
    s2 = writeBytes(s1, dest, slice);
    if (s2.exit?.type === ExitReasonType.PageFault) return { state: s2, ok: true }; // propagate page fault
  }

  const regs = s2.registers.slice();
  regs[7] = BigInt(vLength);
  return { state: { ...s2, registers: regs }, ok: true };
};