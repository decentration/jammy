import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { C, CORE, CORES_SIZE, HUH, OK, WHO } from "../../consts";
import { finish } from "../../helpers";
import { AccEnv, HostCallHandler } from "../../types";

// ΩA – assign (selector 15)
// GP gate order: (☇ if q = ∇) → (CORE if c ≥ C) → (HUH if xs ≠ (xe)a[c])
//                → (WHO if a ∉ NS) → (OK, sets (xe)q[c] = q AND (xe)a[c] = a)
export const assignHandler: HostCallHandler = (state, _id, env) => {
  const core_index = Number(state.registers[7]);            // (c) core index
  const off = Number(state.registers[8]);                   // (o) memory offset ptr to 32 x Q block
  const accountId = BigInt.asUintN(64, state.registers[9]); // (a) the NEW assigner service id

  // GP: q = [µ[o+32i..+32] | i < Q] if ⊆ Vµ else ∇ → ☇ (hard fault, not lazy-map)
  if (checkAccess(state.context!.pageTable, off, CORES_SIZE, false) !== undefined) {
    return { state: { ...state, exit: { type: ExitReasonType.Panic, detail: "assign-queue-oob" } }, ok: true };
  }
  const { bytes, state: s1 } = readBytes(state, off, CORES_SIZE);
  if (!bytes) return { state: s1, ok: true }; // propagate page fault from readBytes

  if (core_index >= C) return finish(s1, CORE);

  const accEnv = env.acc.allocator.env as AccEnv;
  // init if missing.
  accEnv.assignServiceAccount ??= new Map<number, bigint>();
  accEnv.assignCore ??= new Map<number, Uint8Array>();

  const currentServiceId = accEnv.currentServiceId;

  // GP: (▸, HUH, …) otherwise if xs ≠ (xe)a[c] — the per-core assigner privilege χA[c],
  // overlaid by any same-session reassignment (an OK sets (xe)a[c] = a for later calls).
  const assigner = accEnv.assignServiceAccount.get(core_index)
    ?? accEnv.assignersByCore?.[core_index];
  if (assigner === undefined || currentServiceId !== assigner) {
    return finish(s1, HUH);
  }

  // GP: (▸, WHO, …) otherwise if a ∉ NS (NS ≡ N_2^32) — a range check, NOT existence.
  if (accountId >> 32n !== 0n) return finish(s1, WHO);

  // OK: stage the queue vector for this core and hand the assigner privilege to a.
  accEnv.assignCore.set(core_index, bytes.slice());
  accEnv.assignServiceAccount.set(core_index, accountId);

  return finish(s1, OK);
};
