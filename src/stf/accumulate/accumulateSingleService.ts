import { HostEnvInterface, makeHostEnv } from "../../risc-pvm/interpreter/host/hostEnvInterface";
import { Gas } from "../../types";
import { AccumulateState, AccumulateEphemeral, StorageMapEntry, PreimagesBlobItem, PreimagesStatusItem, ReportContext } from "./types";
import { getServiceProgramFromState } from "../loaders";
import { executeProgram } from "../../risc-pvm/interpreter/host/execute/executeService";
import { ExitReasonType } from "../../risc-pvm/interpreter/types";
import { u32 } from "scale-ts";
import { coerceU64, concatAll, DiscriminatorCodec, ResultCodec, toBytes } from "../../codecs";
import { ZI, BS, BI, BL } from "../../risc-pvm/interpreter/host/consts";
import { computeInitialAllocIndex, checkAlloc } from "../../risc-pvm/interpreter/host/helpers";
import { runServicePvm } from "./helpers/runServicePvm";
import { computeThresholdBalance } from "./helpers";
import { rawLookupDeleted, rawLookupStatus } from "./helpers/rawLookupStatus";
import { encodeProtocolInt } from "../../codecs/IntegerCodec";
import { buildAccumulateInputItems, buildAccumulateInputSequence } from "../../codecs/InputSequenceCodec";
import { ENTRY_ACCUMULATE, ENTRY_ON_TRANSFER } from "../../risc-pvm/interpreter/initializer/initRegisters";
import { hash } from '../../utils/crypto';
import { makeStateKey } from '../../state/serialization/key';



export function encodeServiceAccumulateArgs(slot: number, serviceId: number, items: any[]): Uint8Array {
  // B.4

  const encSlot = encodeProtocolInt(slot);
  const encServiceId = encodeProtocolInt(serviceId);
  const encLen = encodeProtocolInt(items.length);

  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log(`[encodeArgs] slot=${slot} sid=${serviceId} itemCount=${items.length}`);
    console.log(`[encodeArgs] varlen bytes: slot=${encSlot.length}, sid=${encServiceId.length}, len=${encLen.length}`);
  }

  // Return variable-length encoded args C.5
  return concatAll(encSlot, encServiceId, encLen);
}

// Encode work items as a vector for fetch selector 5/6
export function encodeWorkItemsVector(items: any[]): Uint8Array {
  if (items.length === 0) {
    return new Uint8Array(0);
  }
  const encodedItems = items.map((item) => ResultCodec.enc(item));
  return concatAll(...encodedItems);
}


export function executeService(state: any, serviceId: number, opts?: { initialGas?: bigint, env?: HostEnvInterface }) {
  const { codeHash, blob } = getServiceProgramFromState(state, serviceId);
  return executeProgram({
    codeHash,
    programBlob: blob,    // container or raw A.2 — host unwraps if needed
    initialGas: opts?.initialGas ?? 50_000n,
    env: opts?.env,
  });
}

let debugAccCallId = 0;


export async function accumulateSingleService(
  state: AccumulateState,          // The chain state
  slot: number,                    // Current slot from (12.19) if needed
  serviceId: number,
  serviceItems: any[],
  blockGasLimit: Gas,
  reportContexts?: ReportContext[], // Per-item report contexts (aligned with serviceItems)
  entropy?: Uint8Array,            // 32-byte entropy from pre_state
  opts?: {
    transfers?: Array<{ src: number; dest: number; amount: bigint; gasLimit: bigint; memo?: Uint8Array }>;
    entryPoint?: bigint;           // ENTRY_ON_TRANSFER for the Ψ_T (on-transfer) invocation
    gas?: bigint;                  // explicit gas budget (sum of transfer gas limits) for on_transfer
    freeGas?: bigint;              // U(f_s, 0): free gas of an always-accumulate service this round
  },
): Promise<AccumulateEphemeral> {
  const xferList = opts?.transfers ?? [];
  // On-transfer mode: deferred transfers present and no work items.
  const isOnTransfer = xferList.length > 0 && serviceItems.length === 0;
  // GP B.9: ΨA runs on s = e except s_d[s]_b = e_d[s]_b + Σ_{r∈x} r_a, x the transfers of i;
  // the credit exists only in this invocation's context and its posterior
  const transferCredit = xferList.reduce((sum, t) => sum + BigInt(t.amount), 0n);
  const callId = debugAccCallId++;
  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log(`[acc:call] id=${callId} svc=${serviceId} slot=${slot} items=${serviceItems.length}`);
    if (serviceItems.length > 0) {
      const first = serviceItems[0];
      console.log(`[acc:item0] service_id=${first.service_id} result_type=${first.result?.ok ? 'ok' : 'err'}`);
      if (first.result?.ok) {
        const okBytes =
          first.result.ok instanceof Uint8Array
            ? first.result.ok
            : Buffer.from(first.result.ok.replace("0x", ""), "hex");
        console.log(`[acc:item0] ok_len=${okBytes.length} ok_hex=${Buffer.from(okBytes).toString('hex').slice(0, 40)}...`);
      }
    }
  }

  let storageWrites: { key: Uint8Array; value: Uint8Array }[] = [];
  let storageDeletes: Uint8Array[] = [];
  let newTransfers: { src: number; dest: number; amount: bigint }[] = [];
  // 1) Retrieve the service codeHash / other relevant info from chain state
  const svc = state.accounts.find(a => a.id === serviceId);
  if (!svc) {
    // If the service doesn't exist or was ejected => no accumulation, gas = 0, B.9
    return { serviceId, selfTerminated: false, storageWrites: [], codeUnavailable: true, itemCount: serviceItems.length };
  }

  // 2) Seed the host env storage from account.storage so the VM sees current state
  const seeded = new Map<string, Uint8Array>();
  // Also track original sizes for computing bytes delta later (seeded map may be mutated by PVM)
  const originalStorageSizes = new Map<string, number>();
  for (const { key, value } of svc.data.storage) {
    const keyHex = Buffer.from(key).toString("hex");
    seeded.set(keyHex, value);
    originalStorageSizes.set(keyHex, value.length);
  }

  // Build C3-indexed storage from raw trie entries (D.1).
  // C3 trie key = makeStateKey(svcIdBytes, H(h)) where H = blake2b.
  // We index by the H(h) portion (27 bytes at positions [1,3,5,7,8..30])
  // so READ can compute H(E4(0xFFFFFFFF) ⌢ storageKey) and look up the value.
  const c3StorageMap = new Map<string, Uint8Array>();
  const rawC3 = svc.data._rawC3 ?? [];
  if (process.env.JAM_DEBUG_C3 === "1") {
    console.log(`[c3] svc=${serviceId} seeded.size=${seeded.size} rawC3.length=${rawC3.length} seededKeys=[${[...seeded.keys()].slice(0,5).join(",")}]`);
  }
  // Build the C3 hash-indexed map whenever raw C3 trie entries exist — NOT only when
  // seeded.size===0. The getStorage fallback consults seeded/staged FIRST, so this is safe.
  // (The old `seeded.size===0` guard made pre-existing C3 entries invisible to READ on the
  // SECOND pass over a service — e.g. on_transfer, where the accumulate phase already seeded
  // one raw-key write — so a persistent counter like `transfer-count` wrongly read NONE.)
  if (rawC3.length > 0) {
    for (const [c3key, value] of rawC3) {
      if (!(c3key instanceof Uint8Array) || !(value instanceof Uint8Array)) continue;
      // Extract H(h) from C3 key — same layout as makeStateKey produces
      const hh = new Uint8Array(27);
      hh[0] = c3key[1]; hh[1] = c3key[3]; hh[2] = c3key[5]; hh[3] = c3key[7];
      hh.set(c3key.subarray(8, 31), 4);
      c3StorageMap.set(Buffer.from(hh).toString("hex"), value);
    }
  }

  // Encode args first so we can provide them via both args zone AND paramBlob vector.
  // For on-transfer, the count is the number of transfers, not work items.
  // GP B.9: the argument is E(τ, s, |i|) with i = i^T ⌢ i^U
  const argsEncoded = encodeServiceAccumulateArgs(slot, serviceId, [...xferList, ...serviceItems]);

  // Encode work items vector for fetch selectors 5/6
  const workItemsEncoded = encodeWorkItemsVector(serviceItems);

  // Encode work items as structured arrays for indexed fetch access (B.5 selectors 5/6)
  // Each work item becomes an array of its encoded fields
  const workItemsList: Uint8Array[][] = serviceItems.map((item: any) => {
    const fields: Uint8Array[] = [];
    // Field 0: service_id (u32)
    fields.push(u32.enc(item.service_id ?? 0));
    // Field 1: code_hash (32 bytes)
    const codeHash = item.code_hash instanceof Uint8Array
      ? item.code_hash
      : (typeof item.code_hash === 'string'
        ? new Uint8Array(Buffer.from(item.code_hash.replace('0x', ''), 'hex'))
        : new Uint8Array(32));
    fields.push(codeHash);
    // Field 2: payload_hash (32 bytes)
    const payloadHash = item.payload_hash instanceof Uint8Array
      ? item.payload_hash
      : (typeof item.payload_hash === 'string'
        ? new Uint8Array(Buffer.from(item.payload_hash.replace('0x', ''), 'hex'))
        : new Uint8Array(32));
    fields.push(payloadHash);
    // Field 3: accumulate_gas (u64)
    fields.push(new Uint8Array(new BigUint64Array([coerceU64(item.accumulate_gas) ?? 0n]).buffer));
    // Field 4: result (full ResultValue encoded)
    fields.push(ResultCodec.enc(item));
    return fields;
  });

  // Build input sequence for FETCH selector 14 per B.5
  // Selector 14 returns E(i) where i = i^T ⌢ i^U
  // C.29: E_U(x) = E(x_p, x_e, x_a, x_y, x_g, O(x_l), ↕x_t)
  // C.33: Work items encoded as E(0, E_U(item))

  const workItemsForCodec = serviceItems.map((item: any, i: number) => {
    const ctx = reportContexts?.[i] ?? reportContexts?.[0];

    // Get result as bytes (blob) or its error code per GP C.34 (O(x_l)).
    let result: Uint8Array | undefined;
    let resultErr: number | undefined;
    const rv = item.result;
    if (rv?.ok) {
      result = rv.ok instanceof Uint8Array
        ? rv.ok
        : new Uint8Array(Buffer.from(String(rv.ok).replace('0x', ''), 'hex'));
    } else if (rv) {
      // Error variant → its C.34 byte (1=∞ … 6=BIG).
      resultErr =
        "out_of_gas" in rv ? 1 :
        "panic" in rv ? 2 :
        "bad_exports" in rv ? 3 :
        "output_oversize" in rv ? 4 :
        "bad_code" in rv ? 5 :
        "code_oversize" in rv ? 6 :
        1;
    }

    return {
      packageHash: toBytes(ctx?.packageSpec?.hash ?? ''),
      exportsRoot: toBytes(ctx?.packageSpec?.exports_root ?? ''),
      authorizerHash: toBytes(ctx?.authorizerHash ?? ''),
      payloadHash: toBytes(item.payload_hash ?? ''),
      gas: coerceU64(item.accumulate_gas) ?? 100000n,
      result,      // blob for `ok` results
      resultErr,   // C.34 code for error results (else encodeOptional defaults to 1=∞)
      authorizerTrace: ctx?.authOutput ? toBytes(ctx.authOutput) : undefined,
      refineLoad: item.refine_load,
    };
  });

  if (process.env.JAM_DEBUG_OPERAND === "1") {
    console.log(`[operand] svc=${serviceId} serviceItems=${serviceItems.length}`);
    workItemsForCodec.forEach((w: any, i: number) => {
      console.log(`  item${i}: gas=${w.gas} resultLen=${w.result?.length ?? 'undef'} resultHead=${w.result ? Buffer.from(w.result.subarray(0,6)).toString('hex') : '-'} pkg=${Buffer.from(w.packageHash).toString('hex')} exports=${Buffer.from(w.exportsRoot).toString('hex')} auth=${Buffer.from(w.authorizerHash).toString('hex')} payload=${Buffer.from(w.payloadHash).toString('hex')} trace=${w.authorizerTrace ? Buffer.from(w.authorizerTrace).toString('hex') : 'none'}`);
    });
  }

  // Map deferred transfers (i^T) to TransferX for the input sequence (on-transfer invocation).
  const transferX = xferList.map((t) => ({
    s: t.src,
    d: t.dest,
    a: t.amount,
    m: t.memo ?? new Uint8Array(128),
    g: t.gasLimit,
  }));

  // Build the conformant input sequence for FETCH selectors 14/15. In accumulate i is
  // always a sequence (GP B.5 ΩY), so an empty i still fetches E(↕[]).
  const inputItems = buildAccumulateInputItems(workItemsForCodec, transferX);
  const inputSequence: Uint8Array = buildAccumulateInputSequence(workItemsForCodec, transferX);
  if (process.env.JAM_DEBUG_ACC === '1') {
    console.log(`[acc:inputSeq] Built input sequence: ${inputSequence.length} bytes for ${serviceItems.length} items`);
    console.log(`[acc:inputSeq] First 20 bytes: [${Array.from(inputSequence.subarray(0, 20)).map((b: number) => '0x' + b.toString(16).padStart(2, '0')).join(', ')}]`);
    console.log(`[acc:inputSeq] Last 30 bytes: [${Array.from(inputSequence.subarray(-30)).map((b: number) => '0x' + b.toString(16).padStart(2, '0')).join(', ')}]`);
  }

  // Build the service accounts lookup map from state so host calls like info/query
  // can find any service account (not just those with staged deltas).
  const accountsMap = new Map<bigint, any>();
  for (const acct of state.accounts) {
    const storageMap = new Map<string, Uint8Array>();
    for (const { key, value } of acct.data.storage) {
      storageMap.set(Buffer.from(key).toString("hex"), value);
    }
    const preimagesMap = new Map<string, Uint8Array>();
    for (const blob of acct.data.preimage_blobs ?? acct.data.preimages_blob ?? []) {
      if (blob.hash && blob.blob) {
        const hashHex = Buffer.from(blob.hash).toString("hex");
        preimagesMap.set(hashHex, blob.blob);
      }
    }
    // Build ledger (d_l) from preimage_requests — GP 9.1
    // Each entry: { key: { hash, length }, value: [up to 3 timeslots] }
    // Maps to: ledger<hexHash, Map<length, Uint8Array>> where the tuple is the CONCATENATION of
    // u64 LE timeslots — GP 9.2.2: the CARDINALITY (0/1/2/3 slots → 0/8/16/24 bytes) encodes the
    // request mode (requested/available/unavailable/re-available) and must be preserved.
    const ledger = new Map<string, Map<number, Uint8Array>>();
    for (const req of (acct.data.preimage_requests ?? []) as any[]) {
      const hHex = Buffer.from(req.key.hash).toString("hex");
      const len = Number(req.key.length);
      const slots = ((req.value ?? []) as any[]).map(v => BigInt(v));
      const tuple = new Uint8Array(8 * slots.length);
      slots.forEach((slotVal, idx) => {
        for (let i = 0; i < 8; i++) tuple[8 * idx + i] = Number((slotVal >> BigInt(i * 8)) & 0xffn);
      });
      let inner = ledger.get(hHex);
      if (!inner) { inner = new Map(); ledger.set(hHex, inner); }
      inner.set(len, tuple);
    }
    const s = acct.data.service;
    accountsMap.set(BigInt(acct.id), {
      storage: storageMap,
      preimages: preimagesMap,
      lookupStorage: new Map(),
      // GP 9.7: threshold uses item count + stored octets from C2 header
      storageItems: Number(s.items ?? 0),
      storedOctets: BigInt(s.bytes ?? 0),
      freeAllowance: BigInt(s.deposit_offset ?? 0),
      rootCodeHash: (() => {
        if (!s.code_hash) return 0n;
        if (s.code_hash instanceof Uint8Array)
          return BigInt('0x' + Buffer.from(s.code_hash).toString('hex'));
        const hex = String(s.code_hash);
        return BigInt(hex.startsWith('0x') ? hex : '0x' + hex);
      })(),
      balance: acct.id === serviceId
        ? BigInt.asUintN(64, BigInt(s.balance ?? 0) + transferCredit)
        : BigInt(s.balance ?? 0),
      gasAccumulate: BigInt(s.min_item_gas ?? 0),
      gasOnTransfer: BigInt(s.min_memo_gas ?? 0),
      cores: new Uint8Array(32),
      selectorMap: new Map(),
      ticketNext: 0n,
      coresOffset: 0,
      ticketIndex: 0,
      ledger,
      createdAt: Number(s.creation_slot ?? 0),
      lastAccSlot: Number(s.last_accumulation_slot ?? 0),
      parentId: Number(s.parent_service ?? 0),
    });
  }

  // Build global preimage map for LOOKUP host call
  const globalPreimageMap = new Map<string, Uint8Array>();
  for (const [, acct] of accountsMap) {
    if (acct.preimages) {
      for (const [hashHex, blob] of acct.preimages) {
        globalPreimageMap.set(hashHex, blob);
      }
    }
  }

  // Encode deferred transfers as 140-byte operands for on_transfer FETCH selectors 16/17:
  // sender(4 LE) ⌢ amount(8 LE) ⌢ memo(128).
  const transfersListEnc: Uint8Array[] = xferList.map((t) => {
    const buf = new Uint8Array(140);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, t.src >>> 0, true);
    dv.setBigUint64(4, BigInt.asUintN(64, t.amount), true);
    const m = t.memo ?? new Uint8Array(128);
    buf.set(m.subarray(0, 128), 12);
    return buf;
  });
  // Selector 16 (full serialized list): count-prefix ⌢ concatenated operands.
  const transfersSer = transfersListEnc.length > 0
    ? concatAll(encodeProtocolInt(transfersListEnc.length), ...transfersListEnc)
    : undefined;

  // Provide storage in env, entropy vector, and workItems vector
  const env = makeHostEnv({
    hostMode: "accumulate", // GP B.13/B.14: scope dispatch to the accumulate set F
    storage: seeded,
    accounts: accountsMap,
    preImage: globalPreimageMap,
    now: BigInt(slot),
    vectors: {
      paramBlob: argsEncoded,
      workItems: workItemsEncoded,
      ...(entropy && entropy.length === 32 && { entropy }),
      authoriserTrace: inputSequence,
      ...(transfersSer && { transfers: transfersSer }),
    },
    transfersList: transfersListEnc,
    inputsList: inputItems,
    workItemsList, // Pass structured work items for indexed access
    initAcc: {
      allocator: {
        index: entropy && entropy.length === 32
          ? computeInitialAllocIndex(serviceId, entropy, slot)
          : 256n, // fallback if no entropy
        env: {
          currentServiceId: BigInt(serviceId),
          // Thread the privilege indices (χ) so handlers can enforce their GP gates:
          // ΩD HUH unless xs=χV; ΩA HUH unless xs=χA[c]; ΩN f≠0 HUH unless xs=χM;
          // ΩN registrar path (protected indices) only for xs=χR.
          root: state.privileges?.register !== undefined ? BigInt(state.privileges.register) : 0n,
          managerId: state.privileges?.bless !== undefined ? BigInt(state.privileges.bless) : undefined,
          designatorId: state.privileges?.designate !== undefined ? BigInt(state.privileges.designate) : undefined,
          assignersByCore: Array.isArray(state.privileges?.assign)
            ? state.privileges.assign.map((sid: any) => BigInt(sid))
            : undefined,
        } as any,
      } as any,
    },
  });

  // GP B.10: Apply check() to find first free slot at or after hash-based candidate
  if (env.acc?.allocator) {
    env.acc.allocator.index = checkAlloc(env, env.acc.allocator.index);
  }

  // Wrap getStorage/deleteStorage to fall back to C3-indexed trie entries
  // for services with raw C3 data but no pre-seeded storage (fuzzer).
  // Track deleted keys so C3 fallback respects deletions.
  if (c3StorageMap.size > 0) {
    const origGet = env.getStorage!;
    const origDel = env.deleteStorage!;
    const c3Deleted = new Set<string>();

    env.getStorage = (key: Uint8Array): Uint8Array | undefined => {
      const staged = origGet(key);
      if (staged !== undefined) return staged;

      // C3 trie lookup per GP D.2: h = E4(0xFFFFFFFF) ⌢ key, then H(h)
      const h = concatAll(u32.enc(0xFFFFFFFF), key.subarray(0, Math.min(key.length, 32)));
      const hh = hash(h);
      const c3Key = Buffer.from(hh.subarray(0, 27)).toString("hex");

      // Respect prior deletions — don't return C3 value for deleted keys
      if (c3Deleted.has(c3Key)) return undefined;
      return c3StorageMap.get(c3Key);
    };

    env.deleteStorage = (key: Uint8Array): void => {
      origDel(key);
      // Mark this key as deleted in C3 so getStorage won't return the old value
      const h = concatAll(u32.enc(0xFFFFFFFF), key.subarray(0, Math.min(key.length, 32)));
      const hh = hash(h);
      c3Deleted.add(Buffer.from(hh.subarray(0, 27)).toString("hex"));
    };

    // Fuzzer raw-C3 path: the preimage-availability dictionary (a_l) is stored as
    // unclassifiable raw C3 trie entries, so `account.ledger` is never populated from
    // pre_state. QUERY/LOOKUP must still see pre-existing solicited/available preimages.
    // The lookup-status trie entry is C3(s, H(E4(z) ⌢ h)) (GP D.2 / D.1) with value
    // E(↕timeslots) = compact_count ⌢ E4(t)…. Forward-compute the key and decode.
    env.queryAvailability = (h32: Uint8Array, z: number): number[] | undefined => {
      // Honor same-block staged ledger mutations FIRST: a forget that expunged (h,z)
      // earlier in this accumulation records an op:"delete" in _ledgerMutations, but the
      // committed c3StorageMap (read below) still holds the stale pre-state value. Without
      // this, a forget→solicit pair on the same (h,z) lets the solicit resurrect the
      // expunged [x,y] entry and (wrongly) append → [x,y,t] instead of seeing it absent and
      // creating a fresh [] (GP ΩF expunge then ΩS "not present" case).
      const lm = (env as any)._ledgerMutations as
        Array<{ hash: Uint8Array; z: number; value: Uint8Array | null; op: string }> | undefined;
      if (lm) {
        for (let i = lm.length - 1; i >= 0; i--) {
          const m = lm[i];
          if (m.z !== z || m.hash.length < 32) continue;
          let same = true;
          for (let b = 0; b < 32; b++) { if (m.hash[b] !== h32[b]) { same = false; break; } }
          if (!same) continue;
          if (m.op === "delete" || m.value == null) return undefined;
          // staged value is the in-memory tuple format: N × u64 LE timeslots.
          const tsm: number[] = [];
          for (let o = 0; o + 8 <= m.value.length; o += 8) {
            tsm.push(m.value[o] | (m.value[o + 1] << 8) | (m.value[o + 2] << 16) | (m.value[o + 3] << 24));
          }
          return tsm;
        }
      }
      // An expunge committed by an earlier invocation this block leaves the raw value stale.
      if (rawLookupDeleted(svc.data, h32, z)) return undefined;
      const hin = concatAll(u32.enc(z >>> 0), h32.subarray(0, 32));
      const hh = hash(hin);
      const c3Key = Buffer.from(hh.subarray(0, 27)).toString("hex");
      const val = c3StorageMap.get(c3Key);
      if (val === undefined) return undefined;
      // Decode E(↕timeslots): 1-byte count (≤3) followed by that many u32 LE timeslots.
      const count = val[0] ?? 0;
      const ts: number[] = [];
      for (let i = 0; i < count; i++) {
        const off = 1 + i * 4;
        if (off + 4 > val.length) break;
        ts.push(val[off] | (val[off + 1] << 8) | (val[off + 2] << 16) | (val[off + 3] << 24));
      }
      return ts;
    };

    // Same fuzzer-path blindness for the preimage blob dictionary a_p (ΩL lookup):
    // the blob trie entry is C3(s, H(E4(2^32-2) ⌢ h[1..30])). Fall back to raw C3.
    const origLookup = env.lookupPreimage;
    env.lookupPreimage = (h32: Uint8Array, targetId?: bigint): Uint8Array | undefined => {
      const direct = origLookup?.(h32, targetId);
      if (direct !== undefined) return direct;
      // C3 fallback is built from THIS service's own _rawC3 (c3StorageMap), so it may only
      // answer for own-service lookups (target === serviceId). A cross-service target must
      // not be satisfied from our raw entries — GP ΩL scopes lookup to the target's own a_p.
      if (targetId !== undefined && targetId !== BigInt(serviceId)) return undefined;
      const hin = concatAll(u32.enc(0xFFFFFFFE), h32.subarray(1, 30));
      const hh = hash(hin);
      const c3Key = Buffer.from(hh.subarray(0, 27)).toString("hex");
      return c3StorageMap.get(c3Key);
    };
  }

  // ΩJ reads the eject target's d_l, which on the fuzzer raw-C3 path is only in the target's
  // raw trie entries (minus entries expunged earlier this block).
  env.queryAvailabilityOf = (sid: bigint, h32: Uint8Array, z: number): number[] | undefined =>
    rawLookupStatus(state.accounts.find(a => BigInt(a.id) === sid)?.data, h32, z);

  // Gas budget: for accumulate, the sum of advertised per-item gas; for on-transfer, the
  // sum of the transfers' gas limits (GP 12.26-12.30).
  // GP 12.24: the single-service accumulate gas is g = U(f_s,0) + Σ(t_g) + Σ(d_g), where
  // f = χ_Z (the always-accumulate / free-gas dictionary). The χ_Z free-gas term U(f_s,0)
  // is folded into the main accumulate invocation here (the on-transfer pass carries Σ(t_g)).
  // Note: every current conformance vector and corpus trace has an empty χ_Z, so this term
  // resolves to 0 in practice — it is GP-fidelity hardening, not a behaviour change today.
  // f is χ_Z in the first round of ∆+ and {} afterwards (GP 12.18), so it comes from the caller
  const alwaysAccGas = opts?.freeGas ?? 0n;
  const advertised = isOnTransfer
    ? (opts?.gas ?? xferList.reduce((sum, t) => sum + (t.gasLimit ?? 0n), 0n))
    : alwaysAccGas + serviceItems.reduce((sum: bigint, it: any) => sum + (coerceU64(it.accumulate_gas) ?? 0n), 0n)
      + xferList.reduce((sum, t) => sum + (t.gasLimit ?? 0n), 0n);

  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log(`[acc:gas-budget] svc=${serviceId} advertised=${advertised} items=${serviceItems.length} blockGas=${blockGasLimit}`);
  }

  // If nothing was paid for, don’t run the VM.
  if (advertised === 0n) {
    return {
      serviceId,
      newTransfers: [],
      newServices: [],
      codeUpgrades: [],
      selfTerminated: false,
      commitmentHash: undefined,
      actualGasUsed: 0n,
      storageWrites: [],
      storageDeletes: [],
      // GP 12.29: N(s) counts the work digests regardless of gas — without this the
      // caller's `?? 1` under-counted multi-item zero-gas aggregates.
      itemCount: serviceItems.length,
      transferCredit,
    };
  }

  // GP 12.24: g = U(f_s, 0) + Σt_g + Σd_g; the round budget only bounds the report prefix (12.18)
  const gasForVm = advertised;

  // 3 prepare args (already encoded as argsEncoded above)
  const args = argsEncoded;
  if (args.length > ZI) throw new Error("Accumulate args exceed ZI");

  // Debug: dump args and workItems encoding
  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log(`[acc:args] len=${args.length}`);
    console.log(`[acc:args] bytes 0-8 (slot+serviceId): [${Array.from(args.slice(0, 9)).map(b => '0x' + b.toString(16).padStart(2, '0')).join(',')}]`);
    console.log(`[acc:args] bytes 8-12 (count): [${Array.from(args.slice(8, 12)).map(b => '0x' + b.toString(16).padStart(2, '0')).join(',')}]`);
    console.log(`[acc:workItems] len=${workItemsEncoded.length} itemCount=${serviceItems.length}`);
  }

  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log(
      `[acc:vm] launching svc=${serviceId} gas=${gasForVm.toString()} argsLen=${args.length}`
    );
  }

  // 3) run the service VM through the standard initializer pipeline
  let pvm;
  try {
    pvm = runServicePvm(state, serviceId, {
      gas: gasForVm,
      args: args,
      env,
      strictVm: false,
      entryPoint: opts?.entryPoint ?? ENTRY_ACCUMULATE, // GP B.4 (ENTRY_ON_TRANSFER for Ψ_T)
    });
  } catch (err) {
    // B.9: if c is null or |c| > WC, return (e, [], null, 0, [])
    // When code is unavailable (no preimage), return immediately with u = 0 (gas used = 0)
    // This happens for ejected services or services whose code preimage isn't available
    if (process.env.JAM_DEBUG_ACC === "1") {
      console.log(`[acc:error] Failed to load service ${serviceId}: ${err}`);
      if (err instanceof Error && err.stack) console.log(`[acc:stack] ${err.stack.split('\n').slice(0, 8).join('\n')}`);
    }
    return {
      serviceId,
      itemCount: serviceItems.length,
      newTransfers: [],
      newServices: [],
      codeUpgrades: [],
      selfTerminated: false,
      commitmentHash: undefined,
      actualGasUsed: 0n,  // B.9: u = 0 when c = ∅
      codeUnavailable: true,  // B.9: Flag that code was unavailable
      storageWrites: [],
      storageDeletes: [],
      storageInsertCount: 0,
      storageValueBytesDelta: 0,
      thresholdBalanceDelta: 0n,
      transferCredit,         // B.9: c = ∅ still yields e = s, which carries the credit
    };
  }

  const exit = pvm.exit?.type;
  const detail = pvm.exit?.detail;

  if (process.env.JAM_DEBUG_ACC === "1") {
    const detailStr = pvm.exit?.detail !== undefined ? ` detail=${String(pvm.exit.detail)}` : "";
    const id = pvm.exit?.id !== undefined ? ` id=${pvm.exit.id.toString()}` : "";
    console.log(
      `[acc:pvm] exit=${ExitReasonType[exit ?? 0]}${detailStr}${id}`
    );
    if (exit === ExitReasonType.PageFault) {
      console.log(
        `[acc:pf] svc=${serviceId} slot=${slot} detail=${detail} gasUsed=${(gasForVm - (pvm.gas ?? 0n)).toString()}`
      );
    }
  }

  // For Accumulate we accept all PVM exit types including Panic (trap instruction).
  // In JAM, trap is used as a normal exit mechanism - the program can trap after
  // completing its work. We collect side effects regardless of exit type.

  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log("[pvm] initialGas", gasForVm.toString());
    console.log("[pvm] finalGas", (pvm.gas ?? 0n).toString());
  }

  const writes = env.getStagedStorageWrites?.() ?? [];
  const dels = env.getStagedStorageDeletes?.() ?? [];

  // NOTE: previous conformance fallback was causing strange problems
  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log("[acc:vm] writes", writes.length, "dels", dels.length);
    for (const w of writes) {
      console.log(
        "[acc:vm] write key=",
        Buffer.from(w.key).toString("hex"),
        "len=",
        w.value.length
      );
    }
    for (const d of dels) {
      console.log("[acc:vm] delete key=", Buffer.from(d).toString("hex"));
    }
  }


  if (process.env.JAM_DEBUG_ACC === "1") {

    const exitT = pvm.exit?.type;

    console.log(
      `[acc:vm] svc=${serviceId} slot=${slot} items=${serviceItems.length}`,
      `exit=${exitT} gasStart=${gasForVm.toString()} gasEnd=${(pvm.gas ?? 0n).toString()}`,
      `Δgas=${(gasForVm - (pvm.gas ?? 0n)).toString()} writes=${writes.length} dels=${dels.length}`
    );

    // Print keys/short values to confirm the expected write shows up
    for (const w of writes) {
      console.log(
        `[acc:vm] write key=${Buffer.from(w.key).toString("hex")} len=${w.value?.length ?? 0}`
      );
    }
    for (const d of dels) {
      console.log(
        `[acc:vm] delete key=${Buffer.from(d).toString("hex")}`
      );
    }
  }



  // GP B.8 collapse function C (checkpoint-taken case): on an exceptional exit
  // (Ψ_M's ☇, incl. an unresolved fault F, or ∞) where the service had taken a ΩC checkpoint, the
  // committed context collapses to the EXCEPTIONAL dimension y — the snapshot at the
  // last checkpoint — NOT the full regular dimension. Restore the staged context to
  // that snapshot BEFORE collecting effects, so every downstream output (storage,
  // transfers, deltas, ledger, yield) reflects the checkpoint, discarding everything
  // the service did after its last checkpoint. Gas spent is NOT restored (it is
  // consumed regardless) — actualGasUsed is read from the PVM below, not from here.
  {
    const exitT = pvm.exit?.type;
    // GP A.44: Ψ_M maps every exit other than ∎ and ∞ (incl. an unresolved fault) to ☇.
    const isExc = exitT === ExitReasonType.OutOfGas || exitT === ExitReasonType.Panic ||
      exitT === ExitReasonType.PageFault;
    const sess = env.acc?.session as any;
    if (isExc && sess?.checkpoint) {
      if (process.env.JAM_DEBUG_ACC === "1") {
        console.log(`[acc:collapse] svc=${serviceId} exit=${ExitReasonType[exitT ?? 0]} checkpoint-taken → restoring to ΩC snapshot (GP B.8)`);
      }
      env.acc.allocator = sess.checkpoint;            // deltas/transfers/provides (structuredClone)
      env.restoreStaged?.(sess.checkpointStaged);     // staged storage layer
      (env as any)._ledgerMutations = sess.checkpointLedger ? sess.checkpointLedger.map((m: any) => ({ ...m })) : undefined;
      sess.yield = sess.checkpointYield;              // yielded output (xy)
    }
  }

  // 4) collect side-effects staged in the env
  storageWrites = env.getStagedStorageWrites?.() ?? [];
  storageDeletes = env.getStagedStorageDeletes?.() ?? [];
  newTransfers =
    env.acc?.allocator?.transfers?.map(t => ({
      src: Number(t.from),
      dest: Number(t.to),
      amount: t.amount,
      gasLimit: (t as any).gasLimit ?? 0n,   // gas budget for the recipient's on_transfer (Ψ_T)
      memo: (t as any).memo,                 // WT-byte memo passed to on_transfer
    })) ?? [];

  // Provided preimages (ΩP / GP 12.34-12.39): {s = target service, i = blob}. Integrated
  // into the target's preimage store + lookup meta by integratePreimages; the PROVIDING
  // service (this one) gets provided_count/provided_size in π.
  const providedPreimages =
    (env.acc?.allocator as any)?.provides?.map((p: any) => ({
      target: Number(p.s),
      blob: p.i instanceof Uint8Array ? p.i.slice() : new Uint8Array(p.i),
    })) ?? [];

  // 5) Compute storage insert/update tracking for gas overhead
  // Compare write keys against seeded storage to determine if INSERT or UPDATE
  let storageInsertCount = 0;
  let storageValueBytesDelta = 0;

  // Track unique keys written (in case of multiple writes to same key)
  const writtenKeys = new Map<string, Uint8Array>();
  for (const w of storageWrites) {
    const keyHex = Buffer.from(w.key).toString("hex");
    writtenKeys.set(keyHex, w.value);  // Last write wins for final value
  }

  if (process.env.JAM_DEBUG_ACC === '1') {
    console.log(`[acc:storage-tracking] svc=${serviceId} storageWrites.length=${storageWrites.length} writtenKeys.size=${writtenKeys.size} originalStorageSizes.size=${originalStorageSizes.size}`);
  }

  for (const [keyHex, newValue] of writtenKeys) {
    // Use originalStorageSizes which captures the pre-PVM state (seeded map may have been mutated)
    const oldSize = originalStorageSizes.get(keyHex);
    if (process.env.JAM_DEBUG_ACC === '1') {
      console.log(`[acc:storage-key] key=${keyHex} newLen=${newValue.length} oldLen=${oldSize ?? 'INSERT'}`);
    }
    if (oldSize === undefined) {
      // New key - INSERT
      storageInsertCount++;
      storageValueBytesDelta += newValue.length;
    } else {
      // Existing key - UPDATE
      storageValueBytesDelta += (newValue.length - oldSize);
    }
  }

  if (process.env.JAM_DEBUG_ACC === '1') {
    console.log(`[acc:storage-result] inserts=${storageInsertCount} bytesDelta=${storageValueBytesDelta}`);
  }

  // 6) Compute threshold balance delta (9.8)
  // Calculate a_t before PVM execution (pre-state)
  const gratisOffset = svc.data.service.deposit_offset ?? 0n;
  const atAnterior = computeThresholdBalance(
    svc.data.storage,
    svc.data.preimages_status ?? [],
    typeof gratisOffset === 'bigint' ? gratisOffset : BigInt(gratisOffset)
  );

  // Build post-state storage by applying writes to a copy of the original
  const postStorage: StorageMapEntry[] = [];
  const writtenKeySet = new Set(writtenKeys.keys());

  // Keep entries not overwritten
  for (const entry of svc.data.storage) {
    const keyHex = Buffer.from(entry.key).toString("hex");
    if (!writtenKeySet.has(keyHex)) {
      postStorage.push(entry);
    }
  }

  // Add new/updated entries from writes
  for (const [keyHex, value] of writtenKeys) {
    postStorage.push({
      key: new Uint8Array(Buffer.from(keyHex, 'hex')),
      value: value
    });
  }

  // Calculate a after PVM execution (post-state)
  const atPosterior = computeThresholdBalance(
    postStorage,
    svc.data.preimages_status ?? [],
    typeof gratisOffset === 'bigint' ? gratisOffset : BigInt(gratisOffset)
  );

  const thresholdBalanceDelta = atPosterior - atAnterior;

  if (process.env.JAM_DEBUG_ACC === '1') {
    console.log(`[acc:threshold] svc=${serviceId} atPre=${atAnterior.toString()} atPost=${atPosterior.toString()} delta=${thresholdBalanceDelta.toString()}`);
  }

  // 7) ephemeral result from PVM + effects
  // GP A.9/B.9: gas_used depends on exit type:
  //   OOG: remaining gas (ξ) is 0 → gas_used = budget
  //   Halt/Panic/PageFault: remaining gas (ξ) > 0 → gas_used = budget - remaining
  const exitType = pvm.exit?.type;
  const actualGasUsed = exitType === ExitReasonType.OutOfGas
    ? gasForVm                     // OOG: full budget consumed (ξ = 0)
    : gasForVm - (pvm.gas ?? 0n);  // Halt/Panic/Fault: actual gas consumed
  if (process.env.JAM_TRACE_ACC === "1" || process.env.JAM_DEBUG_ACC === "1") {
    const yieldVal = (env.acc?.session as any)?.yield;
    console.log(`[acc:result] svc=${serviceId} exit=${ExitReasonType[exitType ?? 0]} gas=${actualGasUsed}/${gasForVm} yield=${yieldVal ? 'yes(' + yieldVal.length + 'B)' : 'no'} hc=${env.hostCallCount ?? 0}`);
  }
  // const selfTerminated = pvm.exit?.type === ExitReasonType.Halt;

  const ep: AccumulateEphemeral = {
    serviceId,
    itemCount: serviceItems.length,  // Track number of work items for statistics
    hostCallCount: env.hostCallCount ?? 0,  // Host call count for g=10 (B.5)
    newTransfers,
    providedPreimages,
    newServices: [],
    codeUpgrades: [],
    selfTerminated: false,
    commitmentHash: undefined,
    actualGasUsed,
    storageWrites,
    storageDeletes,
    storageInsertCount,
    storageValueBytesDelta,
    thresholdBalanceDelta,  //  9.8
    transferCredit,
    // Collect deleted service IDs from eject handler
    deletedServices: Array.from(
      (env.acc?.allocator?.env as any)?.deleted ?? new Set<number>()
    ).map(Number),
    // Collect staged account deltas (full account data for NEW, balance for existing)
    stagedAccountUpdates: (() => {
      const deltas = (env.acc?.allocator?.env as any)?.deltas;
      if (!deltas || deltas.size === 0) return undefined;
      const updates = new Map<number, any>();
      for (const [id, acct] of deltas.entries()) {
        updates.set(Number(id), acct);
      }
      return updates;
    })(),
    // Accumulation output y (GP 12.23 / collapse function C, eq 9960-9989): on a regular Halt (∎)
    // the PVM output o = µ[r7 ... r7+r8] (eq 8895). If o ∈ H (exactly 32 bytes) then y = o — i.e. the
    // accumulation output is the service's HALT RETURN VALUE, not (only) the yield host-call ΩQ. The
    // fuzzy-service emits its output this way (never calls ΩQ), so reading only the yield left θ empty.
    // Precedence per C: o ∈ H (Halt 32-byte output) wins; otherwise fall back to the yield-set value xy.
    accumulationOutput: (() => {
      // Halt-output path (o ∈ H): read µ[r7 ... r7+r8] when the service halted with a 32-byte result.
      if (exitType === ExitReasonType.Halt) {
        const r7 = Number((pvm.registers?.[7] ?? 0n) & 0xFFFFFFFFn);
        const r8 = Number((pvm.registers?.[8] ?? 0n) & 0xFFFFFFFFn);
        if (r8 === 32) {
          try {
            const { readBytesVm } = require("../../risc-pvm/interpreter/instructions/helpers");
            const res = readBytesVm(pvm, r7, 32);
            if (res.bytes && res.bytes.length === 32) {
              const out = new Uint8Array(res.bytes); // copy (bytes is a live memory subarray)
              if (process.env.JAM_DEBUG_ACC === "1") {
                console.log(`[acc:halt-output] svc=${serviceId} y=${Buffer.from(out).toString("hex").slice(0, 24)}…`);
              }
              return out;
            }
          } catch { /* memory range invalid → fall through to yield value */ }
        }
      }
      // Fallback: yield host-call ΩQ value (xy).
      const sess = env.acc?.session as any;
      const y = sess?.yield;
      if (process.env.JAM_DEBUG_ACC === "1" && y !== undefined) {
        console.log(`[acc:yield-collect] svc=${serviceId} type=${y?.constructor?.name} instanceof=${y instanceof Uint8Array} len=${y?.length}`);
      }
      if (y instanceof Uint8Array) return y;
      if (y && y.length >= 32) return new Uint8Array(y); // Buffer or array-like
      return undefined;
    })(),
    // Collect bless result from bless() host call (GP B.20)
    blessResult: (env.acc?.allocator?.env as any)?.blessResult ?? undefined,
    // Collect designate result (ΩD): raw V×336 validator-key payload → applied to ι
    designateResult: (env.acc?.allocator?.env as any)?.designationsRaw ?? undefined,
    // Collect assign result (ΩA, GP 12.19): per-core queue vectors (→ ϕ′[c]) and the
    // handed-off per-core assigner privilege (→ χ′A[c]). Handler-gated on χA[c].
    assignResult: (() => {
      const xeEnv = env.acc?.allocator?.env as any;
      if (xeEnv?.assignCore?.size) {
        return { queues: xeEnv.assignCore, assigners: xeEnv.assignServiceAccount };
      }
      return undefined;
    })(),
    // Collect ledger mutations from SOLICIT/FORGET host calls
    ledgerMutations: (env as any)._ledgerMutations ?? undefined,
  };

  // GP B.8 collapse function C: the accumulation context has two dimensions, the
  // regular (x) and the exceptional (y). The exceptional dimension is only ever
  // written by the checkpoint host-call (ΩC). On an exceptional termination —
  // out-of-gas (∞) or Ψ_M's ☇ (incl. an unresolved fault F) — the committed context collapses to y, NOT x.
  // With no prior checkpoint, y is still the initial context, so EVERY mutation
  // this service made (storage, transfers, provides, new services, ledger, yield,
  // privilege/core/validator changes) is discarded. Only the gas spent and the
  // per-service activity stats survive. Conformance services all Halt (∎), so this
  // branch never fires on the conformance path.
  // NOTE: the checkpoint-taken case (restore to the ΩC snapshot rather than the
  // initial context) is not yet implemented — checkpoints are vanishingly rare in
  // the corpus and the snapshot does not capture host-staged storage writes. Until
  // then we keep the regular dimension when a checkpoint was taken.
  const isExceptional =
    exitType === ExitReasonType.OutOfGas || exitType === ExitReasonType.Panic ||
    exitType === ExitReasonType.PageFault; // GP A.44: unresolved fault → ☇
  const checkpointTaken = !!(env.acc?.session as any)?.checkpoint;
  if (isExceptional && !checkpointTaken) {
    if (process.env.JAM_DEBUG_ACC === "1") {
      console.log(
        `[acc:collapse] svc=${serviceId} exit=${ExitReasonType[exitType ?? 0]} no-checkpoint → reverting all mutations (GP B.8)`
      );
    }
    return {
      serviceId,
      itemCount: ep.itemCount,
      hostCallCount: ep.hostCallCount,
      newTransfers: [],
      providedPreimages: [],
      newServices: [],
      codeUpgrades: [],
      selfTerminated: false,
      commitmentHash: undefined,
      actualGasUsed,
      storageWrites: [],
      storageDeletes: [],
      storageInsertCount: 0,
      storageValueBytesDelta: 0,
      thresholdBalanceDelta: 0n,
      transferCredit,       // y starts as I(s, s), so the credit survives the collapse
      deletedServices: [],
      stagedAccountUpdates: undefined,
      accumulationOutput: undefined,
      blessResult: undefined,
      designateResult: undefined,
      ledgerMutations: undefined,
    };
  }

  return ep;
}