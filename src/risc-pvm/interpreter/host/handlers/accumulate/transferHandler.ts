import { readBytes } from "../../../instructions/helpers";
import { ExitReasonType } from "../../../types";
import { WHO, LOW, SVC_ID, CASH, OK, WT } from "../../consts";
import { finish } from "../../helpers";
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

  const { bytes: memo, state: sAfterRead } = readBytes(sCharged, off, WT);
  if (!memo) {
    return { state: { ...sCharged, exit: { type: ExitReasonType.Panic } }, ok: true };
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

  // Balance check: xs.balance - amount >= threshold
  const threshold = xs.threshold ?? 0n;
  if (amount < threshold) {
    return finish(sCharged, CASH);
  }
  const newBal = xs.balance - amount;
  const existential = env.activationFee ?? 0n;
  if (newBal < existential) {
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