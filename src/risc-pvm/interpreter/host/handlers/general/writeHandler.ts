import { readBytes } from "../../../instructions/helpers";
import { ExitReasonType } from "../../../types";
import { NONE, WHO, FULL, BI, BL, BS } from "../../consts";
import { computeThresholdAfterWrite, finish, computeThresholdBalance } from "../../helpers";
import { HostCallHandler, ServiceAccount } from "../../types";
import { IO_BASE, checkAccess } from "../../../memory";
import { coerceU64 } from "../../../../../codecs";
import { getMergedXs, noteStorageChange, withLiveFootprint } from "../accumulate/helpers";


// ΩW – selector 4
export const writeHandler: HostCallHandler = (s, _id, env) => {

  let kOff = Number(s.registers[7]);      // (kO) key offset
  let kLen = Number(s.registers[8]);      // (kZ) key length
  let vOff = Number(s.registers[9]);      // (vO) value offset
  let vLen = Number(s.registers[10]);     // (vZ) value length (0 -> delete)

  const DBG = process.env.JAM_DEBUG_ACC === "1";
  if (DBG) {
    console.log(`[host-write] kOff=${kOff} kLen=${kLen} vOff=${vOff} vLen=${vLen} r0=${s.registers[0]} r5=${s.registers[5]} pc=${s.pc}`);
  }

  // GP ΩW: key µ[kO..kO+kZ] and value µ[vO..vO+vZ] read if ⊆ Vµ else ∇; k=∇ ∨ v=∇ → ☇.
  // An OOB key/value pointer must hard-fault, not be lazily mapped (transfer-memo class).
  if (checkAccess(s.context!.pageTable, kOff, kLen, false) !== undefined ||
      (vLen > 0 && checkAccess(s.context!.pageTable, vOff, vLen, false) !== undefined)) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "write-ptr-oob" } }, ok: true };
  }

  const { bytes: keyBytes, state: s1 } = readBytes(s, kOff, kLen);
  if (!keyBytes) return { state: s1, ok: true }; // propagate page fault

  const keyHex = Buffer.from(keyBytes).toString("hex");

  // Get previous value (if exists)
  const prev = env.getStorage?.(keyBytes);
  const prevLen = prev ? coerceU64(prev.length) : NONE;


  // Delete case (vLen = 0) - no threshold check needed (reduces footprint)
  if (vLen === 0) {
    env.deleteStorage?.(keyBytes);
    if (prev) noteStorageChange(env, -1n, -(34n + BigInt(kLen) + BigInt(prev.length)));
    return finish(s1, prevLen);
  }

  // Read the new value
  const r = readBytes(s1, vOff, vLen);
  if (!r.bytes) {
    return { state: r.state, ok: true }; // propagate page fault
  }

  const xsId = env.acc?.allocator?.env?.currentServiceId;
  if (xsId === undefined) return finish(r.state, WHO);

  // Compute the threshold balance that would result from this write
  // and verify the account balance can cover it
  const merged = getMergedXs(env);
  const xs = merged && withLiveFootprint(env, xsId, merged);
  if (xs) {
    const newThreshold = computeThresholdAfterWrite(xs, keyHex, prev, r.bytes);

    if (xs.balance < newThreshold) {
      if (DBG) {
        const currentThreshold = computeThresholdBalance(xs);
        console.log(`[host-write] FULL: balance=${xs.balance} < newThreshold=${newThreshold} (current=${currentThreshold})`);
      }
      return finish(r.state, FULL);
    }
  }


  if (process.env.JAM_DEBUG_WRITE === "1") {
    console.log(`[WRITE] svc=${xsId} keyLen=${kLen} key=${keyHex} vOff=0x${vOff.toString(16)} vLen=${vLen} val=${Buffer.from(r.bytes).toString("hex").slice(0,80)}`);
  }

  env.putStorage?.(keyBytes, r.bytes);
  // GP 9.8: |a_s| and a_o follow the write (34 + |k| + |v| per item).
  if (prev) noteStorageChange(env, 0n, BigInt(vLen) - BigInt(prev.length));
  else noteStorageChange(env, 1n, 34n + BigInt(kLen) + BigInt(vLen));
  return finish(r.state, prevLen);
};
