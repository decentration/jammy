import { checkpointAcc } from "../../helpers";
import { HostCallHandler } from "../../types";

// ΩC – checkpoint (selector 17)
// GP B.8: y ← x — copy the regular accumulation dimension into the exceptional one.
// On a later panic/OOG, collapse function C restores to this snapshot (handled in
// accumulateSingleService). We snapshot the FULL staged context: the allocator
// (deltas/transfers/provides, via structuredClone in checkpointAcc) PLUS the staged
// storage layer, ledger mutations, and yield — which the allocator clone does not cover.
export const checkpointHandler: HostCallHandler = (s, _id, env) => {
  checkpointAcc(env);
  const sess = env.acc?.session as any;
  if (sess) {
    sess.checkpointStaged = env.snapshotStaged?.();
    const lm = (env as any)._ledgerMutations as any[] | undefined;
    sess.checkpointLedger = lm ? lm.map(m => ({ ...m })) : undefined;
    sess.checkpointYield = sess.yield;
  }
  const regs = s.registers.slice();
  regs[7] = BigInt(s.gas);
  return { state: { ...s, registers: regs }, ok: true };
};
