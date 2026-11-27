import { readBytes, toLE } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { D, HUH, OK } from "../../consts";
import { finish, readU64LE } from "../../helpers";
import { HostCallHandler, ServiceAccount } from "../../types";
import { getMergedXs, stageAccount } from "./helpers";


const FORGET_DELAY = D;

// ΩF – forget (selector 24)
export const forgetHandler: HostCallHandler = (s, _id, env) => {
  const off = Number(s.registers[7]);                     // (o) - ptr to 32B hash
  const z   = Number(BigInt.asUintN(64, s.registers[8])); // (z) - ledger index (u64, keyed same as solicit)

  // GP ΩF: hash read µ[o..o+32] if ⊆ Vµ else ∇ → PANIC. OOB pointer must hard-fault
  // (☇ → collapse-C), not be lazily mapped (same class as transfer-memo/eject/upgrade/new).
  if (checkAccess(s.context!.pageTable, off, 32, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "forget-hash-oob" } }, ok: true };
  }
  const { bytes: h, state: s1 } = readBytes(s, off, 32);
  if (!h) return { state: s1, ok: true }; // propagate page fault from readBytes
  const hHex = Buffer.from(h).toString("hex");

  const xs = getMergedXs(env);
  if (!xs) return finish(s1, HUH);

  const tNow = env.now?.() ?? 0n;

  // clone nested ledger map for staging
  const ledger = xs.ledger ?? new Map<string, Map<number, Uint8Array>>();
  const newLedger = new Map<string, Map<number, Uint8Array>>(ledger);

  // grab inner map for this hHex and clone if present
  const inner = ledger.get(hHex);
  const innerNew = inner ? new Map<number, Uint8Array>(inner) : undefined;

  // if no entry then
  let tuple = innerNew?.get(z);

  // Fuzzer raw-C3 path: ledger not populated from pre_state. Recover the entry's
  // timeslot sequence by forward-computing the trie key, and materialize it as the
  // in-memory tuple format (u64 per timeslot) the logic below expects.
  if (!tuple && env.queryAvailability) {
    const ts = env.queryAvailability(h, z);
    if (ts) {
      const buf = new Uint8Array(ts.length * 8);
      for (let i = 0; i < ts.length; i++) buf.set(toLE(BigInt(ts[i]), 8), i * 8);
      tuple = buf;
    }
  }
  if (!tuple) return finish(s1, HUH);

  // Decode tuple by length (0 => [], 8 => [x], 16 => [x,y], 24 => [x,y,z]).
  const len = tuple.length;

  // Track ledger mutations for persistence. op distinguishes a key removal
  // (DELETE → footprint -1, GP 9.8) from a value-only transition like [x]→[x,t]
  // (UPDATE → no a_i/a_o change — the (h,z) key still exists).
  const mutations = ((env as any)._ledgerMutations ??= []) as Array<{hash: Uint8Array, z: number, value: Uint8Array | null, op: string}>;

  // a local function to delete (h,z) and remove h from preimages
  const toDelete = () => {
    // remove (h,z) from ledger
    if (innerNew) {
      innerNew.delete(z);
      if (innerNew.size === 0) {
        newLedger.delete(hHex);
      } else {
        newLedger.set(hHex, innerNew);
      }
    }
    // remove h from preimages key-set
    const newPre = new Map(xs.preimages);
    newPre.delete(hHex);

    // stage updated xs (ledger + preimages).
    const updated: ServiceAccount = { ...xs, ledger: newLedger, preimages: newPre };
    stageAccount(env, env.acc.allocator.env.currentServiceId!, updated);
    mutations.push({ hash: h.slice(), z, value: null, op: "delete" }); // null = deleted
  };

  // set (h,z) to [a,b]
  const setTwo = (a: bigint, b: bigint) => {
    const enc = new Uint8Array(16); //[u64a, u64b]
    enc.set(toLE(a, 8), 0);
    enc.set(toLE(b, 8), 8);
    if (!innerNew) {
      const m = new Map<number, Uint8Array>();
      m.set(z, enc);
      newLedger.set(hHex, m);
    } else {
      innerNew.set(z, enc);
      newLedger.set(hHex, innerNew);
    }
    const updated: ServiceAccount = { ...xs, ledger: newLedger };
    stageAccount(env, env.acc.allocator.env.currentServiceId!, updated);
    mutations.push({ hash: h.slice(), z, value: enc, op: "update" });
  };

  if (len === 0) {
    // [] -> delete (h,z) and remove h from preimages
    toDelete();
    return finish(s1, OK);
  }

  if (len === 8) {
    // [x] -> set [x, t]
    const x = readU64LE(tuple, 0);
    setTwo(x, tNow);
    return finish(s1, OK);
  }

  if (len === 16) {
    // [x, y] -> if y < t-D then delete pair + remove h from preimages; else HUH.
    const _x = readU64LE(tuple, 0); // we dont use for delete case
    const y  = readU64LE(tuple, 8);
    if (y < (tNow - BigInt(FORGET_DELAY))) {
      toDelete();
      return finish(s1, OK);
    }
    return finish(s1, HUH);
  }

  if (len === 24) {
    // [x, y, w] -> if y < t-D then set [w, t]; else HUH.
    const _x = readU64LE(tuple, 0);
    const y  = readU64LE(tuple, 8);
    const w  = readU64LE(tuple, 16);
    if (y < (tNow - BigInt(FORGET_DELAY))) {
      setTwo(w, tNow);
      return finish(s1, OK);
    }
    return finish(s1, HUH);
  }

  return finish(s1, HUH);
};