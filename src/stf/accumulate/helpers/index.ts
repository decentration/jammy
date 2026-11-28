import { coerceU64, hexStringToBytes } from "../../../codecs";
import { CORES_COUNT, EPOCH_LENGTH, TOTAL_ACCUMULATE_GAS, TOTAL_GAS_FOR_ALL_ACCUMULATION } from "../../../consts";
import { BI, BL, BS } from "../../../risc-pvm/interpreter/host/consts";
import { makeHostEnv } from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { runBlob } from "../../../risc-pvm/interpreter/runBlob";
import { Gas } from "../../../types/types";
import { compareBytes, toHex } from "../../../utils";
import { hash } from "../../../utils/crypto";
import { AccumulateEphemeral, AccumulateState, PreimagesStatusItem, ReadyRecord, StorageMapEntry } from "../types";
// import { pvmAccumulate } from "../ffi/pvm_ffi/pvm_ffi"; 



/**
 * computeBlockGasLimit:
 *   - (12.20)
 *  */
export function computeBlockGasLimit(
  state: AccumulateState,
): Gas {
  // TODO:
  // 12.20 block budgeting 
  // let g = max(GT , GA ⋅ C + ∑x∈V(χg )(x))
  // ∑x∈V(χg )(x)) is the sum of always accumulate gas from privilged services pre_state.privileges.always_acc
  // so gas limit GT or GA * C + sum of always_acc gas
  // C = 341 for full. 
  // χ: The privileged service indices.
  // χg : The always-accumulate service indices and their basic gas allowance.
  // GA = 10, 000, 000: The gas allocated to invoke a work-report’s Accumulation logic. 
  // GT = 3, 500, 000, 000: The total gas allocated across for all Accumulation. Should be no smaller than GA ⋅ C + ∑g∈V(χg )(g). 
  // TOTAL_ACCUMULATE_GAS = GA
  // TOTAL_GAS_FOR_ALL_ACCUMULATION = GT
  // CORES_COUNT = C

  // we use Math.max to get the max of the two
  // we want to ensure that our final gas limit cannot fall below GT



  let blockGasLimit: Gas = TOTAL_GAS_FOR_ALL_ACCUMULATION // GT
  // Add all the privileges, C (concurrency), etc.

  // sum always accumulate gas
  let sumAlwaysAccGas = 0n;
  for (const entry of state.privileges.always_acc) {
    sumAlwaysAccGas += coerceU64(entry.gas);
  }

  const candidate: Gas = TOTAL_ACCUMULATE_GAS * coerceU64(CORES_COUNT) + sumAlwaysAccGas

  const gt: Gas = TOTAL_GAS_FOR_ALL_ACCUMULATION;

  return candidate > gt ? candidate : gt;

}

// export async function accumulateSingleService(
//   state: AccumulateState,          // The chain state
//   slot: number,                    // Current slot from eq. (12.19) if needed
//   serviceId: number,
//   serviceItems: any[],            // Typically the results relevant to this service
//   blockGasLimit: Gas
// ): Promise<AccumulateEphemeral> {
//   let storageWrites: { key: Uint8Array; value: Uint8Array }[] = [];
//   let storageDeletes: Uint8Array[] = [];
//   let newTransfers: { src: number; dest: number; amount: bigint }[] = [];
//   // 1) Retrieve the service codeHash / other relevant info from chain state
//   const svc = state.accounts.find(a => a.id === serviceId);
//   if (!svc) {
//     // If the service doesn't exist or was self-terminated => no accumulation
//     return { selfTerminated: false, storageWrites: [] };
//   }

//   const currentCodeHash = svc.data.service.code_hash;

//   // 2) Seed the host env storage from account.storage so the VM sees current state
//   const seeded = new Map<string, Uint8Array>();
//   for (const { key, value } of svc.data.storage) {
//     seeded.set(Buffer.from(key).toString("hex"), value);
//   }

//   const env = makeHostEnv({ storage: seeded });

//   // 4) Load blob; if unavailable, fall back to your placeholder path
//   const blob = tryLoadServiceBlob(state, currentCodeHash);
//   if (blob) {
//     const startGas = blockGasLimit;
//     const vm = runBlob(blob, startGas, { env });
//     storageWrites = env.getStagedStorageWrites?.() ?? [];
//     storageDeletes = env.getStagedStorageDeletes?.() ?? [];
//     newTransfers =
//       env.acc?.allocator?.transfers?.map(t => ({
//         src: Number(t.from),
//         dest: Number(t.to),
//         amount: t.amount,
//       })) ?? [];


//   }
//   return await pvmAccumulatePlaceholder(slot, serviceId, currentCodeHash, serviceItems, blockGasLimit, {
//     storageWrites,
//     storageDeletes,
//     newTransfers,
//   });
// }



// export function applyIntermediateChanges(
//   state: AccumulateState,
//   accumulatedOutputs: any[]
// ) {
//   // If some ephemeral changes need final unification
// }


export const norm = (s: string) => s.toLowerCase().replace(/^0x/, "");

export const tryDecode = (v: any): Uint8Array | null => {
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return new Uint8Array(v);
  if (typeof v === "string") {
    if (/^0x/i.test(v)) return hexStringToBytes(v);
    if (/^[0-9a-f]+$/i.test(v)) return new Uint8Array(Buffer.from(v, "hex"));
    try { return new Uint8Array(Buffer.from(v, "base64")); } catch { }
  }
  return null;
};

export const asBytes = (x: any): Uint8Array =>
  x instanceof Uint8Array ? x : hexStringToBytes(String(x));




export function applyDeferredTransfers(state: AccumulateState, accumulatedOutputs: any[]) {
  // GP 12.26-12.30: apply deferred transfers
  // For each transfer, credit amount to destination service's balance.
  // Source balance was already deducted during PVM execution (stagedAccount).
  for (const ep of accumulatedOutputs) {
    const transfers = ep.newTransfers ?? [];
    for (const t of transfers) {
      const dest = state.accounts.find(a => a.id === t.dest);
      if (dest) {
        const prevBal = dest.data.service.balance;
        dest.data.service.balance = (BigInt(dest.data.service.balance) + BigInt(t.amount)) & 0xFFFFFFFFFFFFFFFFn;
        if (process.env.JAM_DEBUG_ACC === "1") {
          console.log(`[deferredTransfer] from=${t.src} to=${t.dest} amount=${t.amount} destBal: ${prevBal} → ${dest.data.service.balance}`);
        }
      }
    }
  }
}

export function integratePreimages(
  state: AccumulateState,
  ephemerals: AccumulateEphemeral[] = [],
) {
  // GP 12.19/12.21: I((d ∪ n) ∖ m, ⋃∆(s)_p) runs at the end of every ∆* round on that round's
  // posterior accounts, so services created this round are included and ejected ones are not.
  // A provision lands only if Y holds (12.22): the target still has d[s]_l[(H(i), |i|)] = [].
  // It sets d[s]_l[(H(i), |i|)] = [τ′] and d[s]_p[H(i)] = i; the footprint a_o is unchanged
  // (GP 9.8: it counts the lookup key (h, z), not the blob).
  const slot = Number(state.slot ?? 0);
  for (const ep of ephemerals) {
    for (const p of (ep.providedPreimages ?? [])) {
      const acct: any = state.accounts.find(a => a.id === p.target);
      if (!acct) continue;
      const h = hash(p.blob);
      const z = p.blob.length;
      const hHex = toHex(h);
      const d = acct.data;

      d.preimage_requests ??= [];
      const req = d.preimage_requests.find((r: any) => {
        const rh = r.key?.hash; const rhHex = rh ? toHex(rh instanceof Uint8Array ? rh : new Uint8Array(rh)) : "";
        return rhHex === hHex && Number(r.key?.length) === z;
      });
      if (req) {
        if ((req.value ?? []).length !== 0) continue;
      } else if (rawLookupLength(d, p.target, h, z) !== 0) {
        continue;
      }

      d.preimages ??= [];
      const haveBlob = d.preimages.some((e: any) =>
        toHex((e.hash ?? e[0]) instanceof Uint8Array ? (e.hash ?? e[0]) : new Uint8Array(e.hash ?? e[0])) === hHex);
      if (!haveBlob) d.preimages.push({ hash: h, blob: p.blob });
      // the blob list later rounds load code and lookups from
      const roundBlobs = d.preimage_blobs ?? (d.preimages_blob ??= []);
      if (!roundBlobs.some((e: any) => e.hash && toHex(new Uint8Array(e.hash)) === hHex)) {
        roundBlobs.push({ hash: h, blob: p.blob });
      }

      if (req) req.value = [slot];
      else d.preimage_requests.push({ key: { hash: h, length: z }, value: [slot] });
    }
  }
}

// Length of d[s]_l[(h, z)] from the raw trie entries C3(s, H(E4(z) ⌢ h)) (GP D.2), or
// undefined when absent or expunged this block.
function rawLookupLength(d: any, sid: number, h: Uint8Array, z: number): number | undefined {
  const deleted = (d._deletedPreimageKeys ?? []) as Array<{ hash: Uint8Array; z: number }>;
  if (deleted.some(k => k.z === z && compareBytes(k.hash, h) === 0)) return undefined;
  const raw: [Uint8Array, Uint8Array][] = d._rawC3 ?? [];
  const e4 = new Uint8Array([z & 0xff, (z >>> 8) & 0xff, (z >>> 16) & 0xff, (z >>> 24) & 0xff]);
  const hin = new Uint8Array(4 + 32);
  hin.set(e4, 0); hin.set(h.subarray(0, 32), 4);
  const hh = hash(hin);
  const sb = [sid & 0xff, (sid >>> 8) & 0xff, (sid >>> 16) & 0xff, (sid >>> 24) & 0xff];
  for (const [k, val] of raw) {
    if (k[0] !== sb[0] || k[2] !== sb[1] || k[4] !== sb[2] || k[6] !== sb[3]) continue;
    if (k[1] !== hh[0] || k[3] !== hh[1] || k[5] !== hh[2] || k[7] !== hh[3]) continue;
    let same = true;
    for (let i = 0; i < 23; i++) if (k[8 + i] !== hh[4 + i]) { same = false; break; }
    if (same) return val[0] ?? 0;
  }
  return undefined;
}

// export async function pvmAccumulate(
//   slot: number,
//   serviceId: number,
//   codeHash: Uint8Array,
//   serviceItems: any[],
//   chainPartial: any,
//   gasLimit: number
// ): Promise<AccumulateEphemeral> {
//   const itemsJson = JSON.stringify(serviceItems);
//   const resBytes  = jamPvmAccumulate(
//       slot, 
//       serviceId,
//       codeHash,                // pass raw 32 bytes
//       Buffer.from(itemsJson),
//       gasLimit
//   );
//   return JSON.parse(resBytes.toString());
// }

// export async function pvmAccumulatePlaceholder(
//   slot: number,
//   serviceId: number,
//   codeHash: Uint8Array,
//   items: any[],
//   gasLimit: Gas,
//   effects?: {
//     storageWrites?: { key: Uint8Array; value: Uint8Array }[];
//     storageDeletes?: Uint8Array[];
//     newTransfers?: { src: number; dest: number; amount: bigint }[];
//   }
// ): Promise<AccumulateEphemeral> {
//   // TODO: Real code would call the PVM FFI, which we have started. 
//   // but we just return a dummy ephemeral object
//   return {
//     newTransfers: effects?.newTransfers ?? [],
//     newServices: [],
//     codeUpgrades: [],
//     selfTerminated: false,
//     commitmentHash: undefined,
//     actualGasUsed: 0n,
//     storageWrites: effects?.storageWrites ?? [],
//     storageDeletes: effects?.storageDeletes ?? [],
//   };
// }




// (12.7) queue-editing “E”
export function editQueue(bucket: ReadyRecord[], done: Set<string>): ReadyRecord[] {
  return bucket.filter(r => !done.has(toHex(r.report.package_spec.hash)))
    .map(r => ({
      ...r,
      dependencies: r.dependencies.filter(dep => !done.has(toHex(dep)))
    }));
}


export function updateReadyQueue(
  state: AccumulateState,
  slot: number,
  preStateSlot: number,
  waiting: ReadyRecord[],
) {

  if (process.env.JAM_DEBUG_ACC === "1") console.log("waiting", waiting.map(r => toHex(r.report.package_spec.hash)));
  let accumulatedHashes: Uint8Array[] = [];
  // 1) scrub every bucket with the hashes we just accumulated
  const done = new Set(accumulatedHashes.map(h => toHex(h)));
  state.ready_queue = state.ready_queue.map(b => editQueue(b, done));

  const newIdx = slot % EPOCH_LENGTH;
  const oldLandingBucket = state.ready_queue[preStateSlot % EPOCH_LENGTH];

  // 2) find which of the new waiting reports aren’t already present implying that they are fresh.
  const existingReports = new Set(state.ready_queue.flatMap(b => b.map(r => toHex(r.report.package_spec.hash))));
  const freshReports = waiting.filter(r => !existingReports.has(toHex(r.report.package_spec.hash)));

  wipeSkippedBuckets(state, preStateSlot, slot);

  // if report in current bucket is accumulatable we add 

  // Check the old landing bucket and see if any reports from the landing bucket are in the 
  // waiting list. If they are then we remove those items from the waiting list. 
  // But if they are not then they will be accumulated. 
  const checkedReports = oldLandingBucket.filter(r => {
    const hash = toHex(r.report.package_spec.hash);
    return !freshReports.some(w => toHex(w.report.package_spec.hash) === hash);
  });

  // 4) merge: keep what survived the scrub + add the fresh ones
  const current = state.ready_queue[newIdx];

  const merged = [...current, ...freshReports]

  // put the result into the bucket
  state.ready_queue[newIdx] = merged;


}

function wipeSkippedBuckets(state: AccumulateState, preSlot: number, newSlot: number) {
  // 3) blank out any buckets that were skipped between slots.
  // GP 12.34: ω′_{m−i} ≡ [] for 1 ≤ i < (τ′ − τ). The bound is the TRUE slot gap,
  // not the modular one — once a full epoch elapses every prior bucket is stale, so
  // cap at EPOCH_LENGTH (a modular delta would collapse to 0 when τ and τ′ share an
  // epoch index across one or more whole epochs, leaving stale buckets uncleared).
  const oldIdx = preSlot % EPOCH_LENGTH;
  const delta = Math.min(Math.max(newSlot - preSlot, 0), EPOCH_LENGTH);

  // we wipe out the buckets that were skipped
  for (let i = 1; i <= delta; i++) {
    state.ready_queue[(oldIdx + i) % EPOCH_LENGTH] = [];
  }
}

export function rotateAccumulated(
  state: AccumulateState,
  prevSlot: number,
  currentSlot: number,
) {
  // const E = state.accumulated.length; 

  // if (currentSlot < prevSlot) throw new Error(`slot went backwards (${prevSlot} → ${currentSlot})`);

  // let slotDiff = currentSlot - prevSlot;
  // if (slotDiff > E) slotDiff = E;

  // console.log("slotDiff", slotDiff);
  state.accumulated.shift();
  state.accumulated.push([])

}


export function gasBookeeping(acceptedReports: ReadyRecord[], blockGasLimit: Gas) {
  // 1) gas bookkeeping: sum all gas used in the accepted reports
  const gasUsed = acceptedReports.reduce(
    (sum, r) => sum + r.report.results.reduce((s, x) => s + (coerceU64(x.accumulate_gas) ?? 0n), 0n)
    , 0n);

  // 2) exit early if we used up all gas
  if (gasUsed >= blockGasLimit) return 0n as Gas;

  //3) reduce the gas limit by the sum of all gas used in the accepted reports and clamp to zero
  blockGasLimit -= gasUsed;
  if (blockGasLimit < 0n) blockGasLimit = 0n;


  return blockGasLimit;


}

// Compute threshold balance a_t GP 9.8
export function computeThresholdBalance(
  storageEntries: StorageMapEntry[],
  preimageStatusEntries: PreimagesStatusItem[],
  gratisOffset: bigint
): bigint {
  // a_i = 2 * |preimages_status| + |storage|
  const ai = 2n * BigInt(preimageStatusEntries.length) + BigInt(storageEntries.length);
  let ao = 0n;

  // Preimage status entries: each has 81 bytes overhead + the preimage length
  for (const p of preimageStatusEntries) {
    ao += 81n + 32n; // 81 + hash length as placeholder
  }

  // Storage entries: 34 + |key| + |value| per entry
  for (const s of storageEntries) {
    ao += 34n + BigInt(s.key.length) + BigInt(s.value.length);
  }

  const threshold = BigInt(BS) + BigInt(BI) * ai + BigInt(BL) * ao - gratisOffset;
  return threshold > 0n ? threshold : 0n;
}
