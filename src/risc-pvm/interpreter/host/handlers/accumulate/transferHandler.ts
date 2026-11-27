import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { WHO, LOW, SVC_ID, CASH, OK, WT } from "../../consts";
import { computeThresholdBalance, finish } from "../../helpers";
import { AccEnv, HostCallHandler } from "../../types";
import { getMergedXs, getStagedOnly, stageAccount } from "./helpers";

// ΩT – transfer (selector 20)
// r7 = (d) destination service ID (directly, not an index)
// r8 = (a) amount
// r9 = (l) gas limit for on_transfer callback
// r10 = (o) ptr to memo (WT bytes)
//
// Gas: 10 base, +gasLim on success (GP 0.7.2)
export const transferHandler: HostCallHandler = (s, _id, env) => {
  const destIdRaw = BigInt.asUintN(64, s.registers[7]); // (d)- destination service ID
  const amount = BigInt.asUintN(64, s.registers[8]); // (a) - amount
  const gasLim = BigInt.asUintN(64, s.registers[9]); // (l) - gas limit for on_transfer
  const off = Number(s.registers[10]);      // (o) - ptr to memo (WT bytes)

  // dispatchHostCall already charges the 10-gas basicGasCost before calling this handler.
  // we do not charge base gas here - that would double-count it.
  let sCharged = s;

  // GP ΩT (eq 11455-11490): t = (…, m = µ[o…o+WT], …) if N[o…o+WT] ⊆ Vµ, else ∇; and
  // `if t = ∇ → (☇)`. I.e. if the memo region is NOT accessible memory, the transfer
  // PANICS (exceptional exit) — this is checked BEFORE dest/gas/balance. The guest's
  // transfer self-tests pass deliberately out-of-bounds memo pointers to assert this.
  // We must hard-fault here, not lazily map the page and continue.
  if (checkAccess(s.context!.pageTable, off, WT, false) !== undefined) {
    return { state: { ...sCharged, exit: { type: ExitReasonType.Panic, detail: "transfer-memo-oob" } }, ok: true };
  }

  const { bytes: memo, state: sAfterRead } = readBytes(sCharged, off, WT);
  if (!memo) {
    return { state: sAfterRead, ok: true }; // propagate page fault from readBytes
  }
  sCharged = sAfterRead;

  // Resolve destination service ID: if upper 32 bits are non-zero → WHO
  const upper32 = destIdRaw >> 32n;
  if (upper32 !== 0n) {
    return finish(sCharged, WHO);
  }
  const destId = destIdRaw; // valid service ID

  // Destination service must exist
  const dest = getStagedOnly(env, destId) ?? env.getService(destId);
  if (!dest) return finish(sCharged, WHO);

  // gasLim must be >= dest.gasOnTransfer
  if (gasLim < dest.gasOnTransfer) {
    return finish(sCharged, LOW);
  }

  const xe = env.acc.allocator.env as AccEnv;
  const xsId = xe.currentServiceId ?? SVC_ID;
  const xs = getMergedXs(env);
  if (!xs) return finish(sCharged, WHO);

  // GP ΩT (graypaper-0.7.2 L11479/L11503): b = (xs)_b − a; CASH iff b < (xs)_t, where (xs)_t is the
  // PAYER's OWN footprint-derived threshold (GP 9.8: max(0, BS + BI·a_i + BL·a_o − a_f)) — NOT 0 and
  // NOT the activation fee. The prior `xs.threshold ?? 0n` was always 0n on the accumulate path
  // (committed services never carry a .threshold field), so CASH only fired when the payer would go
  // negative — GP-under-gating. Same bug class as ΩN (newHandler). BS already encodes the existential
  // minimum, so the separate activation-fee check below is subsumed and removed.
  const threshold = computeThresholdBalance(xs);
  const newBal = xs.balance - amount;
  if (process.env.JAM_DEBUG_XFER === "1") {
    console.log(`[XFER] from=${xsId} to=${destId} amount=${amount} bal=${xs.balance} newBal=${newBal} threshold=${threshold} -> ${newBal < threshold ? "CASH(newBal<(xs)_t)" : "OK"}`);
  }
  if (newBal < threshold) {
    return finish(sCharged, CASH);
  }

  // Check we have enough remaining gas for gasLim
  if (sCharged.gas < gasLim) {
    return { state: { ...sCharged, exit: { type: ExitReasonType.OutOfGas } }, ok: true };
  }

  // Success path: charge gasLim
  sCharged = { ...sCharged, gas: sCharged.gas - gasLim };

  stageAccount(env, xsId, { ...xs, balance: newBal });

  const ax = env.acc.allocator;
  ax.transfers ??= [];
  ax.transfers.push({
    from: xsId,
    to: destId,
    amount,
    gasLimit: gasLim,
    memo: memo.slice(),
  });

  return finish(sCharged, OK);
};