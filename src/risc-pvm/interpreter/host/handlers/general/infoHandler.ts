import { writeBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { NONE } from "../../consts";
import { encodeInfoHelper } from "../../helpers";
import { HostCallHandler, ServiceAccount } from "../../types";
import { getMergedXs, getStagedOnly, withLiveFootprint } from "../accumulate/helpers";

export const infoHandler: HostCallHandler = (s, _id, env) => {
  const rawId = BigInt.asUintN(64, s.registers[7]);
  const dest = Number(s.registers[8]); // destination offset (o)
  // 0.7.2: offset register changed from r11 to r9, length from r12 to r10
  const reqF = Number(s.registers[9] ?? 0n);   // (f) offset into vector
  const reqL = Number(s.registers[10] ?? 0n);  // (l) requested length

  // branching for (a)
  const xsId = env.acc?.allocator?.env?.currentServiceId;
  const targetId = (rawId === NONE ? xsId : rawId);

  if (process.env.JAM_DEBUG_INFO === "1") {
    console.log(`[infoHandler] ENTRY: rawId=${rawId}, xsId=${xsId}, targetId=${targetId}, dest=${dest}`);
  }

  let acct: ServiceAccount | undefined;
  if (targetId === undefined) {
    acct = undefined;
  } else if (targetId !== undefined) {
    acct = getStagedOnly(env, targetId);
    if (acct) acct = withLiveFootprint(env, targetId, acct);
  }

  if (!acct) {
    if (process.env.JAM_DEBUG_INFO === "1") {
      console.log(`[infoHandler] acct undefined, returning NONE`);
    }
    // wehn v is empty, write nothing to memory
    const r = s.registers.slice();
    r[7] = NONE;
    return { state: { ...s, registers: r }, ok: true };
  }

  // encode service info (80 bytes with our helper)
  const v = (env.encodeInfo ?? encodeInfoHelper)(acct);
  const vLength = v.length;
  if (process.env.JAM_DEBUG_INFO === "1") {
    console.log(`[infoHandler] vLength=${vLength} expected=80 hasCustomEncoder=${!!env.encodeInfo}`);
    console.log(`[infoHandler] bytes=${Buffer.from(v).toString('hex')}`);
  }

  const f = Math.min(reqF, vLength);
  const l = Math.min(reqL, vLength - f);

  // if l > 0, attempt the write; panic on OOB (read-only / unmapped)
  let s1 = s;
  if (l > 0) {
    // GP ΩI: N(o..o+l) ⊄ V*µ → ☇.
    if (checkAccess(s.context!.pageTable, dest, l, true) !== undefined) {
      return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "info-dest-oob" } }, ok: true };
    }
    const next = writeBytes(s, dest, v.subarray(f, f + l));
    if (next.exit?.type === ExitReasonType.PageFault) {
      return { state: next, ok: true }; // propagate page fault
    }
    s1 = next;
  }

  // GP v0.7.2: only r7 ← |v| (vector length), no other registers modified
  const r = s1.registers.slice();
  r[7] = BigInt(vLength);
  return { state: { ...s1, registers: r }, ok: true };
};

