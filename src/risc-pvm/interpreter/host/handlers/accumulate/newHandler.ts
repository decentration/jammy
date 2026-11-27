import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { BI, BL, BS, CASH, CORES_SIZE, FULL, HASH_BYTES, HUH, MAX_LABEL, RING_START, WHO } from "../../consts";
import { advanceAllocator, checkAlloc, computeThresholdBalance, finish, zeroService } from "../../helpers";
import { HostCallHandler, ServiceAccount } from "../../types";
import { getMergedXs, stageAccount } from "./helpers";


// ΩN – new (selector 18)
export const newHandler: HostCallHandler = (s, _id, env) => {
  const off =          Number(s.registers[7]);                // (o) – offset pointer to 32-byte code-hash
  const labelBE =      BigInt.asUintN(64, s.registers[8]);    // (l) – 2^32-bit label (taking low 64)
  const gasAcc =       BigInt.asUintN(64, s.registers[9]);    // (g) – min gas for accumulate
  const gasTrans =     BigInt.asUintN(64, s.registers[10]);   // (m) – min gas for on-transfer
  const flags =        BigInt.asUintN(64, s.registers[11]);   // (f) – flags 
  const explicitIdx =  BigInt.asUintN(64, s.registers[12]);   // (i) – candidate index in ring

  // code-hash and label checks. GP: code-hash read µ[o..o+32] if ⊆ Vµ else ∇ → PANIC.
  // OOB pointer must hard-fault (☇ → collapse-C), not be lazily mapped (transfer-memo class).
  if (checkAccess(s.context!.pageTable, off, HASH_BYTES, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "new-hash-oob" } }, ok: true };
  }
  const { bytes: hash, state: s1 } = readBytes(s, off, HASH_BYTES);
  if (!hash) return { state: s1, ok: true }; // propagate page fault from readBytes
  if (labelBE > MAX_LABEL) return { state: { ...s, exit: { type: ExitReasonType.Panic } }, ok: true };

  // xs – current payer - allow either currentServiceId (xe.m) no need for SVC_ID fallback
  const xsId = env.acc?.allocator?.env?.currentServiceId; // xs
  // if (xsId === undefined) return finish(s1, WHO);

  const xe = env.acc.allocator.env;
  if (!(xe.deltas instanceof Map))  xe.deltas  = new Map<bigint, ServiceAccount>();
  if (!(xe.deleted instanceof Set)) xe.deleted = new Set<bigint>();
  const isRoot = (xe.root !== undefined) && (xsId === xe.root);

  // GP ΩN: (▸, HUH, …) otherwise if f ≠ 0 ∧ xs ≠ (xe)m — only the manager privilege χM
  // may create with non-zero flags. (Was a dead self-comparison of xs against itself.)
  if (flags !== 0n && (xe.managerId === undefined || xsId !== xe.managerId))
    return finish(s1, HUH);

  // otherwise if sb < (xs)t
  // payer xs from accumulate session
  // const payer = env.getService(payerId);
  // // funds check
  // if (!payer || payer.balance < ACTIVATION_FEE) return finish(s1, CASH);


  // Effective xs (merged staged-over-committed); if truly missing, treat as zero
  const xs0 = getMergedXs(env) ?? zeroService();

  // GP ΩN (line 11330): the new account a = (c, s{}, l{(c,l)↦[]}, b at, …). Its balance b
  // is set to its OWN threshold at, and the creator xs is debited the same at. Per GP 9.8
  // the threshold is computed from the account's storage footprint:
  //   a_i = 2·|a_l| + |a_s| = 2·1 + 0 = 2          (one solicited code preimage, empty storage)
  //   a_o = Σ_{(h,z)∈a_l}(81+z) + Σ_{a_s}(34+|k|+|v|) = (81 + code_len) + 0
  //   at  = max(0, BS + BI·a_i + BL·a_o − a_f),  a_f = 0 for a fresh account.
  // (Previously balance was a flat ACTIVATION_FEE stub of 10n, leaving the new account
  //  under-funded and its footprint a_i/a_o serialized as 0.)
  const newItems  = 2n;                            // a_i
  const newOctets = 81n + labelBE;                 // a_o = 81 + code_len (labelBE === l)
  const at = BigInt(BS) + BigInt(BI) * newItems + BigInt(BL) * newOctets; // a_t (a_f = 0)

  const newAccount: ServiceAccount = {
    storage:       new Map(),
    preimages:     new Map(),
    lookupStorage: new Map(),
    rootCodeHash:  BigInt("0x" + Buffer.from(hash).reverse().toString("hex")),
    balance:       at,                       // GP: initial balance = at (the new account's threshold)
    gasAccumulate: gasAcc,
    gasOnTransfer: gasTrans,
    cores:         new Uint8Array(CORES_SIZE),
    selectorMap:   new Map(),
    ticketNext:    0n,
    coresOffset:   0,
    ticketIndex:   0,
    storedOctets:  newOctets,                // a_o — counted footprint (incl. solicited code)
    storageItems:  Number(newItems),         // a_i
    freeAllowance: 0n,                        // a_f
  };


 {  //(c, l) key for lookup storage
    const key = new Uint8Array(32 + 4);
    key.set(hash, 0); // as read from memory
    key[32] = Number(labelBE & 0xffn); // label low byte
    key[33] = Number((labelBE >> 8n) & 0xffn); //  mid byte
    key[34] = Number((labelBE >> 16n) & 0xffn); // high byte
    key[35] = Number((labelBE >> 24n) & 0xffn); // top byte
    const clKey = Buffer.from(key).toString("hex");
    newAccount.lookupStorage.set(clKey, new Uint8Array(0));
  }

  // GP B (ΩN, line 11330): new account solicits its own code preimage —
  // a_l[(c, l)] = []  (c = code hash, l = code length, here `labelBE`).
  // The in-session PROVIDE (ΩP) host-call reads `ledger` (a_l) to confirm the
  // empty solicitation; without it a NEW→PROVIDE in the same accumulate session
  // returns HUH ("Err(ActionInvalid)"). lookupStorage above only feeds the C3
  // serialization at end of accumulation, not the live PROVIDE check.
  {
    const cHex = Buffer.from(hash).toString("hex");
    const inner = new Map<number, Uint8Array>();
    inner.set(Number(labelBE), new Uint8Array(0));
    newAccount.ledger = new Map<string, Map<number, Uint8Array>>([[cHex, inner]]);
  }


  const postDebit = xs0.balance - at;

  // GP B ΩN (line 11367): CASH iff s_b < (xs)_t, where s_b = (xs)_b − at is the PAYER's post-debit
  // balance and (xs)_t is the PAYER's OWN threshold — its footprint-derived minimum balance
  // (GP 9.8: max(0, BS + BI·a_i + BL·a_o − a_f)), NOT the new account's at. The prior `?? at`
  // fallback used the new account's threshold, demanding balance ≥ 2·at; GP-wrong (masked at
  // accumulate 30/30 only because real-trace payers always carry a derived footprint).
  const threshold = computeThresholdBalance(xs0);

  // otherwise if sb < (xs)t  -> CASH
  if (xsId !== undefined && postDebit < threshold) return finish(s1, CASH);
  
  const debitedXs: ServiceAccount = (xsId !== undefined)
    ? { ...xs0, balance: postDebit }
    : xs0; // if no xsId, no debit


  // branch: explicit candidate allowed only if xs == (xe)r and explicitIdx < S
  if (isRoot && explicitIdx < RING_START) {

    // GP B.12: i ∈ K((xe)d) — slot occupied if staged OR (committed AND not ejected)
    const staged = xe.deltas.has(explicitIdx);
    const live = env.hasService?.(explicitIdx) ?? false;
    const deleted = xe.deleted?.has?.(explicitIdx) ?? false;
    const taken = staged || (live && !deleted);
    if (taken) {// add last part for if explicitIdx is already used
      return finish(s1, FULL);
    }

    // stage deltas
    stageAccount(env, explicitIdx, newAccount);
    stageAccount(env, xsId, debitedXs);   

    return finish(s1, explicitIdx);
  }

  // GP B.12 ΩN ring allocation: allocate at current cursor xi, then advance
  let candidate = env.acc.allocator.index;
  // cursor already points to a free slot (set by computeInitialAllocIndex or previous advance)
  // After allocation, advance: i* = check(S + (xi − S + 42) mod ring_span)
  env.acc.allocator.index = checkAlloc(env, advanceAllocator(candidate));


  // stage deltas
  stageAccount(env, candidate, newAccount);
  if (xsId !== undefined) {
    stageAccount(env, xsId, debitedXs);
  }
  return finish(s1, candidate);

};
