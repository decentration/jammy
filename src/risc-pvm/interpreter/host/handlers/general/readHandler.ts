import { readBytes, writeBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { NONE } from "../../consts";
import { finish } from "../../helpers";
import { HostCallHandler } from "../../types";

// ΩR – read (selector 3)
export const readHandler: HostCallHandler = (s, _id, env) => {
  const selRaw = s.registers[7];         // service index
  const ko   = Number(s.registers[8]);   // key offset
  const kz   = Number(s.registers[9]);   // key length
  const dest = Number(s.registers[10]);  // μ destination
  const fOff = Number(s.registers[11]);  // value‑offset
  let   len  = Number(s.registers[12]);  // length‑requested

  // 1. read key bytes from memory - panic if unmapped
  // GP ΩR: k = µ[kO..kO+kZ] if ⊆ Vµ else ∇; v=∇ → ☇. An empty range is always ⊆ Vµ.
  if (kz > 0 && checkAccess(s.context!.pageTable, ko, kz, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "read-key-oob" } }, ok: true };
  }
  const { bytes: key, state: s1 } = readBytes(s, ko, kz);
  
  if (!key) return { state: s1, ok: true }; // propagate page fault

  // B.7: service index s determines which service’s storage to read from.
  // If s = NONE (2^64-1) or matches current service, read from current service.
  // Otherwise read from the specified service’s committed storage.
  const NONE_VAL = (1n << 64n) - 1n;
  const serviceId = BigInt.asUintN(64, selRaw);
  let value: Uint8Array | undefined;

  const currentSvcId = env.acc?.allocator?.env?.currentServiceId;
  if (serviceId === NONE_VAL || serviceId === currentSvcId) {
    // Read from current service’s storage (includes staged writes)
    value = env.getStorage?.(key);
  } else {
    // Read from another service’s committed storage
    const otherAcct = env.getService(serviceId);
    if (otherAcct) {
      const keyHex = Buffer.from(key).toString("hex");
      value = otherAcct.storage.get(keyHex);
    }
  }

  if (process.env.JAM_DEBUG_READ === "1") {
    const kh = Buffer.from(key).toString("hex");
    const vh = value ? Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value)).toString("hex") : "MISS";
    console.log(`[READ] svc=${currentSvcId} keyLen=${kz} key=${kh} -> ${value ? (value.length + "B v=" + vh) : "NONE"}`);
  }

  if (!value) return finish(s1, NONE);  // key missing

  // Ensure value is a proper Uint8Array (C3 entries may be plain objects after clone)
  if (!(value instanceof Uint8Array)) value = new Uint8Array(value);

  // 5. slice blob — B.7: copy min(fz, |v| - fo) bytes
  // When fz=0, zero bytes are copied (query-only: r7 returns |v|)
  const vLength = value.length;
  const f = Math.min(fOff, vLength);
  const copyLen = Math.min(len, vLength - f);
  const slice = value.subarray(f, f + copyLen);

  // //6. TODO! storage full placeholder. (After Refine/Accumulate is complete we update this)
  // const isStoreFull = env.isFull?.() ?? false;
  // if (isStoreFull) return finish(s1, FULL);

  // 7. write bytes to destination (skip if nothing to copy)
  let s2 = s1;
  if (copyLen > 0) {
    // GP ΩR: N(o..o+l) ⊄ V*µ → ☇.
    if (checkAccess(s1.context!.pageTable, dest, copyLen, true) !== undefined) {
      return { state: { ...s1, exit: { type: ExitReasonType.Panic, detail: "read-dest-oob" } }, ok: true };
    }
    s2 = writeBytes(s1, dest, slice);
    if (s2.exit?.type === ExitReasonType.PageFault) return { state: s2, ok: true }; // propagate page fault
  }
  // 8. success — r7 = value length
  const regs = s2.registers.slice();
  regs[7] = BigInt(vLength);
  return { state: { ...s2, registers: regs }, ok: true };
};