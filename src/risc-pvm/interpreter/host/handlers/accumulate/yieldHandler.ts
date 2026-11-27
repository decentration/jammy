import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { HASH_BYTES, OK } from "../../consts";
import { finish } from "../../helpers";
import { AccumulateY, HostCallHandler } from "../../types";

// ΩY – yield (selector 25)
export const yieldHandler: HostCallHandler = (s, _id, env) => {
  const off = Number(s.registers[7]); // (o)

  // GP ΩY: h = µ[o..o+32] if ⊆ Vµ else ∇ → ☇ (hard fault, not lazy-map)
  if (checkAccess(s.context!.pageTable, off, HASH_BYTES, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "yield-hash-oob" } }, ok: true };
  }
  const { bytes: h, state: s1 } = readBytes(s, off, HASH_BYTES);
  if (!h) return { state: s1, ok: true }; // propagate page fault from readBytes

  // write h into the y (session) of the accumulation context
  const sess = env.acc?.session as AccumulateY;
  if (sess) {
    sess.yield = h.slice();
    if (process.env.JAM_DEBUG_ACC === "1") {
      console.log(`[yield] Stored 32B hash: ${Buffer.from(h).toString('hex').slice(0, 32)}...`);
    }
  } else if (process.env.JAM_DEBUG_ACC === "1") {
    console.log(`[yield] WARNING: no session object, yield hash lost!`);
  }

  return finish(s1, OK);
};
