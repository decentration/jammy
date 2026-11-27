import { readBytes, toLE } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { HASH_BYTES, SVC_ID, HUH, FULL, OK, BI, BL } from "../../consts";
import { computeThresholdBalance, finish } from "../../helpers";
import { HostCallHandler, ServiceAccount } from "../../types";
import { getMergedXs, stageAccount } from "./helpers";

// Effect:
//   - if (h,z) not present in xs.ledger, create [] at that key
//   - if present and value is [x,y] (16 bytes), append t -> [x,y,t] (24 bytes) Otherwise HUH
//   - Guard: if updated xs.balance < at, FULL
//   - Stage updated xs into (xe).d

// ΩS – solicit (selector 23)
export const solicitHandler: HostCallHandler = (s, _id, env) => {
  const off = Number(s.registers[7]);  // (o)
  const z   = Number(s.registers[8]);  // (z)

  // GP ΩS: h = µ[o..o+32] if ⊆ Vµ else ∇ → ☇ (hard fault, not lazy-map)
  if (checkAccess(s.context!.pageTable, off, HASH_BYTES, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "solicit-hash-oob" } }, ok: true };
  }
  const { bytes: h, state: s1 } = readBytes(s, off, HASH_BYTES);
  if (!h) return { state: s1, ok: true }; // propagate page fault from readBytes
  const hHex = Buffer.from(h).toString("hex");

  const xsId = env.acc?.allocator?.env?.currentServiceId ?? SVC_ID;
  const xs: ServiceAccount | undefined = getMergedXs(env);
  if (!xs) return finish(s1, HUH);

  // build updated ledger entry 
  // ledger: Map<hex32, Map<number, Uint8Array>>
  const outer = xs.ledger ?? new Map<string, Map<number, Uint8Array>>();
  const inner = outer.get(hHex) ?? new Map<number, Uint8Array>();
  let existing = inner.get(z); // may be undefined

  // Fuzzer raw-C3 path: ledger is only seeded from preimage_requests, never from
  // pre_state trie entries. Recover the entry via the forward-computed trie key
  // (mirrors forgetHandler) — otherwise a solicit on a forgotten [x,y] entry would
  // wrongly create a fresh [] request instead of appending (GP 9.5: [x,y] → [x,y,t]).
  if (!existing && env.queryAvailability) {
    const ts = env.queryAvailability(h, z);
    if (ts) {
      const buf = new Uint8Array(ts.length * 8);
      for (let i = 0; i < ts.length; i++) buf.set(toLE(BigInt(ts[i]), 8), i * 8);
      existing = buf;
    }
  }

  if (process.env.JAM_DEBUG_SOLICIT === "1") {
    console.log(`[solicit] svc=${xsId} h=${hHex} z=${z} existing=${existing ? existing.length + "B" : "NONE"} bal=${xs.balance}`);
  }

  let updatedTuple: Uint8Array | undefined;
  if (!existing) {
    // (h,z) missing -> set to []
    updatedTuple = new Uint8Array(0);
  } else if (existing.length === 16) {
    // case: [x,y] -> append t -> [x,y,t]
    const t = env.now?.() ?? 0n;
    const withT = new Uint8Array(24);
    withT.set(existing, 0);
    withT.set(toLE(t, 8), 16);
    updatedTuple = withT;
  } else {
    return finish(s1, HUH);
  }

  // GP ΩS / 9.8: FULL iff a_b < a_t, where a_t is the threshold of the POST-solicitation
  // account a (solicit leaves the balance untouched, so a_b = xs.balance). The footprint
  // delta from this solicit: a brand-new a_l key (insert) adds a_i += 2 and a_o += 81 + z
  // (GP 9.8 K(a_l) term) → +(BI·2 + BL·(81+z)); a re-request appending t to an existing
  // [x,y] leaves K(a_l) and z unchanged → +0. (NOT env.activationFee — the `?? 0n` fallback
  // was an always-on GP-wrong gate; see threshold-fallback-bug-class.)
  const solicitDelta = existing ? 0n : (BigInt(BI) * 2n + BigInt(BL) * (81n + BigInt(z)));
  const at = computeThresholdBalance(xs) + solicitDelta;
  if (xs.balance < at) return finish(s1, FULL);

  // stage updated xs with a cloned ledger (don’t mutate committed maps)
  const newOuter = new Map(outer);
  const newInner = new Map(inner);
  newInner.set(z, updatedTuple);
  newOuter.set(hHex, newInner);

  const updatedXs: ServiceAccount = { ...xs, ledger: newOuter };
  stageAccount(env, xsId, updatedXs);

  // Track this ledger mutation for persistence in applyIntermediateChanges.
  // op distinguishes a brand-new a_l key (INSERT → footprint +1, GP 9.8) from an
  // append to an existing [x,y] entry (UPDATE → no a_i/a_o change).
  const mutations = ((env as any)._ledgerMutations ??= []) as Array<{hash: Uint8Array, z: number, value: Uint8Array, op: string}>;
  mutations.push({ hash: h.slice(), z, value: updatedTuple!, op: existing ? "update" : "insert" });

  return finish(s1, OK);
};
