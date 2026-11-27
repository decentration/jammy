import { u32, u64 } from "scale-ts";
import { fromLE, toLE } from "../instructions/helpers";
import { InterpreterState } from "../types";
import { BI, BL, BS, BYTES_PER_SLOT, C, CORES_SIZE, D, E, F, GA, GI, GR, GT, H, HUH, I, INFO_BYTES, J, K, L, N, O, P, Q, R, RING_ADVANCE, RING_SPAN, RING_START, S, T, U, V, WA, WB, WC, WE, WG, WM, WP, WR, WT, WX, Y, ZA, ZI, ZP, ZZ } from "./consts";
import { hash as blake2bHash } from "../../../utils/crypto";
import { AccEnv, AccumulateContext, DesignationEntry, DesignationMap, FetchVector, ServiceAccount, ServiceId } from "./types";
import { HostEnvInterface } from "./hostEnvInterface";
import { coerceU64 } from "../../../codecs";
import { encodeProtocolInt } from "../../../codecs/IntegerCodec";


// // ΩY fetch vector selector map 
// // This is a lookup table thats turns the value in register[10] into which blob the fetch function should return 
// export const fetchVecSelectorMap: Record<number, FetchVector | undefined> = {
//     0: "config",        // c
//     1: "paramBlob",       // n
//     2: "returnBlob",      // r
//     // 3‑6: imports / work‑items variants (x / i)
//     3: "imports", 4: "workItems", 5: "imports", 6: "imports",
//     // 7‑13: program‑blob sub‑vectors (p...)
//     7: "paramBlob", 8: "paramBlob", 9: "paramBlob",
//     10: "paramBlob", 11: "paramBlob", 12: "paramBlob", 13: "paramBlob",
//     // 14‑15: authoriser trace (o)
//     14: "authoriserTrace", 15: "authoriserTrace",
//     // 16‑17: transfer list (t)
//     16: "transferList", 17: "transferList"
// };

export const buildFetchConfigVector = (): Uint8Array => {
  const enc = (x: number | bigint, bytes: 2 | 4 | 8) =>
    toLE(typeof x === "bigint" ? x : BigInt(x), bytes);

  // Graypaper v0.7.1 Appendix B.5 (ΩY fetch, φ10 = 0) defines the exact protocol-parameters
  // encoding as a concatenation of little-endian integers:
  //
  //   E8(BI), E8(BL), E8(BS),
  //   E2(C), E4(D), E4(E),
  //   E8(GA), E8(GI), E8(GR), E8(GT),
  //   E2(H), E2(I), E2(J), E2(K),
  //   E4(L),
  //   E2(N), E2(O), E2(P), E2(Q), E2(R), E2(T), E2(U), E2(V),
  //   E4(WA), E4(WB), E4(WC), E4(WE), E4(WM), E4(WP), E4(WR), E4(WT), E4(WX), E4(Y)
  //
  // NOTE: This is version-sensitive; do not “widen” fields to 32-bit unless the spec says so.
  const parts: Uint8Array[] = [
    // Alphabetical order per Graypaper B.5
    enc(BI, 8),
    enc(BL, 8),
    enc(BS, 8),
    enc(C, 2),
    enc(D, 4),
    enc(E, 4),
    // F excluded per B.5
    enc(GA, 8),
    enc(GI, 8),
    enc(GR, 8),
    enc(GT, 8),
    enc(H, 2),
    enc(I, 2),
    enc(J, 2),
    enc(K, 2),
    enc(L, 4),
    // M not in spec
    enc(N, 2),
    enc(O, 2),
    enc(P, 2),
    enc(Q, 2),
    enc(R, 2),
    // S excluded per B.5
    enc(T, 2), // T: Max extrinsics in work package (must be < E for service validation)
    enc(U, 2),
    enc(V, 2),
    enc(WA, 4),
    enc(WB, 4),
    enc(WC, 4),
    enc(WE, 4),
    // WG excluded per B.5
    enc(WM, 4),
    enc(WP, 4),
    enc(WR, 4),
    enc(WT, 4),
    enc(WX, 4),
    enc(Y, 4),
  ];

  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }

  if (process.env.JAM_DEBUG_HOST === '1') {
    console.log(`[buildFetchConfigVector] hex: ${Buffer.from(out).toString('hex')}`);
    console.log(`[buildFetchConfigVector] length: ${out.length}`);
  }

  return out;
};

export type finishState = { state: InterpreterState; ok: boolean };

export function finish(s: InterpreterState, c: bigint): finishState {
  return {
    // Host-calls return their primary result in r7 only. 
    state: { ...s, registers: Object.assign([], s.registers, { 7: c }) },
    ok: true
  };
}


// B.6 (info general function) ->  (m) -> GP 0.7.2 encoding:
// E(a_c, E8(a_b, a_t, a_g, a_m, a_o), E4(a_i), E8(a_f), E4(a_r, a_a, a_p))
// Total = 32+8+8+8+8+8+4+8+4+4+4 = 96 bytes
export function encodeInfoHelper(sa: ServiceAccount): Uint8Array {
  const out = new Uint8Array(INFO_BYTES); // 96 bytes
  let p = 0;

  // a_c — 32-byte code hash (written as big-endian bytes = original hash byte order)
  const tc = sa.rootCodeHash > 0n
    ? ((): Uint8Array => {
      const hex = sa.rootCodeHash.toString(16).padStart(64, '0');
      const b = new Uint8Array(32);
      for (let i = 0; i < 32; i++)
        b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return b;
    })()
    : new Uint8Array(32);
  out.set(tc, p); p += 32;

  // a_b — balance (u64)
  out.set(toLE(sa.balance & 0xFFFF_FFFF_FFFF_FFFFn, 8), p); p += 8;

  // a_t — threshold balance (u64, computed)
  //   B_S=100, B_I=10, B_L=1
  const storageCount = sa.storageItems ?? 0;
  const storageBytes = sa.storedOctets ?? 0n;
  const gratis = sa.freeAllowance ?? 0n;
  const threshold = sa.threshold ?? (() => {
    const raw = 100n + 10n * BigInt(storageCount) + storageBytes - gratis;
    return raw > 0n ? raw : 0n;
  })();
  out.set(toLE(threshold & 0xFFFF_FFFF_FFFF_FFFFn, 8), p); p += 8;

  // a_g — accumulateMinGas (u64)
  out.set(toLE(sa.gasAccumulate, 8), p); p += 8;

  // a_m — onTransferMinGas (u64)
  out.set(toLE(sa.gasOnTransfer, 8), p); p += 8;

  // a_o — stored octets (u64)
  out.set(toLE(storageBytes, 8), p); p += 8;

  // a_i — storage items (u32)
  out.set(toLE(BigInt(storageCount), 4), p); p += 4;

  // a_f — free allowance (u64)
  out.set(toLE(gratis, 8), p); p += 8;

  // a_r — creation timeslot (u32)
  out.set(toLE(BigInt(sa.createdAt ?? 0), 4), p); p += 4;

  // a_a — last accumulation timeslot (u32)
  out.set(toLE(BigInt(sa.lastAccSlot ?? 0), 4), p); p += 4;

  // a_p — parent service ID (u32)
  out.set(toLE(BigInt(sa.parentId ?? 0), 4), p); p += 4;

  return out;
}


// checkpoint helper
export function checkpointAcc(env: { acc: AccumulateContext }) {
  env.acc.session.checkpoint = structuredClone(env.acc.allocator);
}


// GP B.10: Compute initial allocator index from hash of (serviceId, entropy, timeslot)
// i = check((E4⁻¹(H(E(s, η'₀, H_T))) mod (2³² − S − 2⁸)) + S)
// E(s, η'₀, H_T) per GP C.3-C.5: E(s) ⌢ E(η'₀) ⌢ E(H_T)
// where E(natural) = protocol integer, E(blob) = identity
export function computeInitialAllocIndex(serviceId: number, entropy: Uint8Array, timeslot: number): bigint {
  const encS = encodeProtocolInt(serviceId);    // protocol int encoding of service index
  const encT = encodeProtocolInt(timeslot);      // protocol int encoding of timeslot
  // Concatenate: E(s) ⌢ η'₀ ⌢ E(H_T)
  const buf = new Uint8Array(encS.length + 32 + encT.length);
  buf.set(encS, 0);
  buf.set(entropy.subarray(0, 32), encS.length);
  buf.set(encT, encS.length + 32);
  const h = blake2bHash(buf);
  // E4⁻¹ of first 4 bytes = u32 LE
  const raw = new DataView(h.buffer, h.byteOffset).getUint32(0, true);
  const candidate = (BigInt(raw) % RING_SPAN) + RING_START;
  if (process.env.JAM_DEBUG_ALLOC === "1") {
    console.log(`[alloc:init] svc=${serviceId} slot=${timeslot} eta0=${Buffer.from(entropy.subarray(0, 32)).toString("hex")} hash=${Buffer.from(h.subarray(0, 4)).toString("hex")} candidate=0x${candidate.toString(16)}`);
  }
  return candidate;
}

// GP B.12 ΩN: Advance allocator by 42 positions in the ring after allocation
// i* = check(S + (xi − S + 42) mod (2³² − S − 2⁸))
export function advanceAllocator(xi: bigint): bigint {
  return RING_START + ((xi - RING_START + RING_ADVANCE) % RING_SPAN);
}

// GP B.14: check — find first free index, stepping by +1
// check(i) = i if i ∉ K(e_d), else check(next)
// K(e_d) = keys of the service dictionary (committed + staged, minus deleted)
export function checkAlloc(env: HostEnvInterface, i: bigint): bigint {
  let candidate = i;
  const xe = env.acc?.allocator?.env as any;
  let iterations = 0;
  for (; ;) {
    const staged = xe?.deltas?.has?.(candidate) ?? false;
    const live = env.hasService?.(candidate) ?? false;
    const deleted = xe?.deleted?.has?.(candidate) ?? false;
    // Slot is occupied if staged (newly created) OR (committed AND not ejected)
    const occupied = staged || (live && !deleted);
    if (!occupied) return candidate;
    // Step by +1 per GP B.14: (i − S + 1) mod (2³² − 2⁸ − S) + S
    candidate = RING_START + ((candidate - RING_START + 1n) % RING_SPAN);
    if (++iterations > 100000) throw new Error("checkAlloc: ring full after 100k iterations");
  }
}


export type DecodedDesignations = {
  designations: DesignationMap;                            // slotIndex -> destId
  entries: Map<ServiceId, DesignationEntry>;               // destId -> entry
};

// for designateHandler 
export const decodeDesignationsVector = (v: Uint8Array): DecodedDesignations | null => { //v is the memory slice

  if (v.length === 0) return { designations: new Map(), entries: new Map() };;
  if (v.length % BYTES_PER_SLOT !== 0) return null

  const designations: DesignationMap = new Map();
  const entries = new Map<ServiceId, DesignationEntry>();

  for (let i = 0; i < v.length; i += BYTES_PER_SLOT) { // for each 336-byte slot 

    const slotIdx = i / BYTES_PER_SLOT;

    const destId = fromLE(v, i, 8);

    designations.set(slotIdx, destId);


    // v.subarray(i, i + BYTES_PER_SLOT)); 
    // we set the index to the bigint value at offset i
    if (!entries.has(destId)) {
      entries.set(destId, {
        boundCodeHash32: new Uint8Array(0),
        role: 0,
        witnessBaseOffset: 0,
        witnessIndex: new Map()
      });
    }
  }

  return { designations, entries };
};


// Decode [x,y] from the 16-byte payload (little-endian 64-bit each)
export const readU64LE = (u: Uint8Array, o: number) =>
  (BigInt(u[o + 0])) | (BigInt(u[o + 1]) << 8n) | (BigInt(u[o + 2]) << 16n) | // bitwise OR combining bits
  (BigInt(u[o + 3]) << 24n) | (BigInt(u[o + 4]) << 32n) | (BigInt(u[o + 5]) << 40n) |
  (BigInt(u[o + 6]) << 48n) | (BigInt(u[o + 7]) << 56n);


export const zeroService = (): ServiceAccount => ({
  storage: new Map(), preimages: new Map(), lookupStorage: new Map(),
  rootCodeHash: 0n, balance: 0n, gasAccumulate: 0n, gasOnTransfer: 0n,
  cores: new Uint8Array(CORES_SIZE), selectorMap: new Map(),
  ticketNext: 0n, coresOffset: 0, ticketIndex: 0,
});

// CLONE HELPERS
export const cloneObj = <T>(o?: T) => (o ? { ...o } : undefined);
export const cloneMap = <K, V>(m?: Map<K, V>) => new Map<K, V>(m ?? []);
export const cloneSet = <T>(s?: Set<T>) => new Set<T>(s ?? []);
export const cloneU8 = (u?: Uint8Array) => (u ? u.slice() : undefined);

// for designate handler
export const cloneEntry = (e: DesignationEntry) => ({
  boundCodeHash32: e.boundCodeHash32.slice(),
  role: e.role,
  witnessBaseOffset: e.witnessBaseOffset,
  witnessIndex: e.witnessIndex
    ? new Map([...e.witnessIndex].map(([k, v]) => [k, { x: v.x, y: v.y }]))
    : undefined,
});


export function hydrateAccEnv(xeLike: Partial<AccEnv> | undefined): AccEnv {
  const deltas =
    xeLike?.deltas instanceof Map
      ? xeLike!.deltas as Map<bigint, ServiceAccount>
      : new Map<bigint, ServiceAccount>();

  const deleted =
    xeLike?.deleted instanceof Set
      ? xeLike!.deleted as Set<bigint>
      : new Set<bigint>();

  return {
    deltas,
    deleted,
    currentServiceId: xeLike?.currentServiceId,
    root: xeLike?.root,
    managerId: xeLike?.managerId,
    designatorId: xeLike?.designatorId,
    assignersByCore: xeLike?.assignersByCore,
    designations:
      xeLike?.designations instanceof Map ? xeLike.designations : new Map(),
    designationsRaw:
      xeLike?.designationsRaw ? xeLike.designationsRaw.slice() : undefined,
    assignServiceAccount:
      xeLike?.assignServiceAccount instanceof Map ? xeLike.assignServiceAccount : new Map(),
    assignCore:
      xeLike?.assignCore instanceof Map ? xeLike.assignCore : new Map(),
    designationEntries:
      xeLike?.designationEntries instanceof Map ? xeLike.designationEntries : new Map(),
  };
}


// GP 9.8
const PREIMAGE_OVERHEAD = 81n;   //  preimage entry
const STORAGE_OVERHEAD = 34n;    // storage entry (32-byte key hash + 2 encoding bytes)

export function computeThresholdBalance(xs: ServiceAccount): bigint {
  // GP 9.7: θ(a) = BS + BI × |a_s| + a_o - a_f
  // Start with C2 header values (committed state), then add staged storage delta.
  const headerItems = BigInt(xs.storageItems ?? 0);
  const headerOctets = xs.storedOctets ?? 0n;
  const headerFreeAllowance = xs.freeAllowance ?? 0n;

  // Count staged storage entries (written during this accumulation)
  let stagedItems = 0n;
  let stagedOctets = 0n;
  if (xs.storage) {
    for (const [keyHex, value] of xs.storage) {
      stagedItems += 1n;
      stagedOctets += STORAGE_OVERHEAD + coerceU64(keyHex.length / 2) + coerceU64(value.length);
    }
  }

  // Total = header (committed) + staged (new writes during accumulation)
  const totalItems = headerItems + stagedItems;
  const totalOctets = headerOctets + stagedOctets;

  const at = coerceU64(BS) + coerceU64(BI) * totalItems + totalOctets - headerFreeAllowance;
  return at > 0n ? at : 0n;
}

/**
 * Compute threshold balance after a proposed storage write.
 * GP 9.7: θ = BS + BI × items + octets - freeAllowance
 * Computes the delta from adding/updating this key-value pair.
 */
export function computeThresholdAfterWrite(
  xs: ServiceAccount,
  keyHex: string,
  prevValue: Uint8Array | undefined,
  newValue: Uint8Array
): bigint {
  const baseThreshold = computeThresholdBalance(xs);
  const keyLen = BigInt(keyHex.length / 2);
  const newLen = BigInt(newValue.length);

  if (prevValue) {
    // Update existing key: only value size changes
    const oldLen = BigInt(prevValue.length);
    return baseThreshold + coerceU64(BL) * (newLen - oldLen);
  } else {
    // New key: add item count + overhead + key + value
    return baseThreshold + coerceU64(BI) + coerceU64(BL) * (STORAGE_OVERHEAD + keyLen + newLen);
  }
}
