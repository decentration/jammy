import { AccEnv, AccumulateContext, FetchVector, HostMode, ServiceAccount } from "./types";
import { cloneEntry, cloneMap, cloneSet, cloneU8, encodeInfoHelper, hydrateAccEnv } from "./helpers"
import { ExitReasonType, RunInnerMachineFn } from "../types";
import { MachineEntry } from "./innerMem/types";

// output option parameters
export interface HostEnvInterface {
  // Invocation context (GP B.13/B.14): scopes which host functions are in the
  // dispatch set F. Refine-only calls (sel 6-13) are out-of-set during accumulate
  // and vice-versa — out-of-set selectors return WHAT. Undefined = no scoping.
  hostMode?: HostMode;

  // seconds since JAM CE (4.4), 8 byte
  now(): bigint; // ΩG

  // Return byte‑blob for the requested ΩY fetch vector or null if absent.
  fetchVector(name: FetchVector): Uint8Array | null; // vLength in ΩY 

  machineTable: Map<number, MachineEntry>; // ΩM, table of inner-machines (Refine)... m of (m, e) 
  runInnerMachine?: RunInnerMachineFn;

  getStorage?: (key: Uint8Array) => Uint8Array | undefined;  // as[k] / ss[k] in ΩR and ΩW 
  putStorage?: (key: Uint8Array, value: Uint8Array) => void; // mutate ΩW
  deleteStorage?: (key: Uint8Array) => void; // delete ΩW
  // Fuzzer raw-C3 fallback for the preimage-availability dict a_l (ΩQ/ΩL): returns the
  // timeslot sequence for (hash, length) by forward-computing C3(s, H(E4(z) ⌢ h)).
  queryAvailability?: (hash: Uint8Array, length: number) => number[] | undefined;
  // Same fallback for another service's a_l (ΩJ reads the eject target's d_l).
  queryAvailabilityOf?: (serviceId: bigint, hash: Uint8Array, length: number) => number[] | undefined;
  lookupPreimage?: (hash: Uint8Array, targetId?: bigint) => Uint8Array | undefined;  // ΩL provides ap[...] value (scoped to the target service's own a_p — GP ΩL)
  getInfo?: (id: bigint) => any; // t in ΩI
  encodeInfo?: (info: any) => Uint8Array; // m in ΩI
  hasService?: (id: bigint) => boolean; // used by various
  isFull?(): boolean; //  ΩW and ΩE to retrun FULL

  historicalLookup?: (hash: Uint8Array) => Uint8Array | undefined; // ΩH
  exportOffset?: number;  // ΩE offset to export data
  exportSegments?: Uint8Array[]; // ΩE mutable array that gathers x segments to export e of (m, e)

  getService: (id: bigint) => ServiceAccount | undefined;
  putService: (id: bigint, ac: ServiceAccount) => void;

  acc: AccumulateContext; // (x,y)

  activationFee?: bigint; // global existential deposit / minimum balance

  onPageFault?: (addr: number, len: number, code: number) => void;
  getStagedStorageWrites?: () => { key: Uint8Array; value: Uint8Array }[];
  getStagedStorageDeletes?: () => Uint8Array[];
  getAllStorageEntries?: () => { key: Uint8Array; value: Uint8Array }[];
  clearStaged?: () => void;
  // GP B.8 collapse function C / ΩC checkpoint: snapshot/restore the staged STORAGE
  // layer (store + stagedWrites/Deletes + used) so an exceptional exit can revert to
  // the last checkpoint. The allocator (deltas/transfers/provides) is snapshotted
  // separately via structuredClone in checkpointAcc.
  snapshotStaged?: () => any;
  restoreStaged?: (snap: any) => void;

  ioBuffer?: Uint8Array;

  // Structured work items for indexed fetch access (B.5 selectors 5/6)
  // Each work item is an array of encoded fields
  workItemsList?: Uint8Array[][];
  // Current work item index for sel=6
  currentWorkItemIndex?: number;
  // Deferred transfers for on_transfer indexed fetch (B.5 selectors 16/17).
  // Each entry is the 140-byte transfer operand: sender(4) ⌢ amount(8) ⌢ memo(128).
  transfersList?: Uint8Array[];
  // Accumulate inputs E(i[k]) for fetch selector 15 (GP B.5 ΩY).
  inputsList?: Uint8Array[];

  // Host call counting for gas overhead (g=10 per call, B.5)
  hostCallCount?: number;
  incrementHostCallCount?: () => void;

}

// input option parameters
export interface HostEnvOptions {
  hostMode?: HostMode;
  vectors?: Partial<Record<FetchVector, Uint8Array>>;
  now?: bigint;
  storage?: Map<string, Uint8Array>;
  capBytes?: number;
  preImage?: Map<string, Uint8Array>;
  infoMap?: Map<string, Uint8Array>;
  expOff?: number;
  expSegs?: Uint8Array[];
  machines?: Map<number, { p: Uint8Array; u: any; i: number }>;
  runInnerMachine?: RunInnerMachineFn;
  accounts?: Map<bigint, ServiceAccount>;
  activationFee?: bigint; // global existential deposit / minimum balance
  initAcc?: Partial<AccumulateContext>;

  ioBuffer?: Uint8Array;
  ioBufferSize?: number;
  // Structured work items for indexed fetch access (B.5 selectors 5/6)
  workItemsList?: Uint8Array[][];
  currentWorkItemIndex?: number;
  // Deferred transfers for on_transfer indexed fetch (B.5 selectors 16/17)
  transfersList?: Uint8Array[];
  // Accumulate inputs E(i[k]) for fetch selector 15
  inputsList?: Uint8Array[];
}

export function makeHostEnv(opts: HostEnvOptions = {}): HostEnvInterface {
  const {
    hostMode,
    vectors = {},
    now = 0n,
    storage,
    capBytes = Infinity,
    preImage,
    infoMap,
    expOff,
    expSegs,
    machines,
    runInnerMachine,
    accounts,
    activationFee = 0n,
    initAcc,

  } = opts;

  // Convert the vectors object into a Map for fast lookup
  const keyStr = (u8: Uint8Array) => Buffer.from(u8).toString("hex");
  const keyU8 = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));

  const map = new Map(Object.entries(vectors) as [FetchVector, Uint8Array][]);
  const store = storage ?? new Map<string, Uint8Array>();
  // stagedWrites is keyed (last-write-wins) and a delete TOMBSTONES any staged write
  // for that key: applyIntermediateChanges applies deletes before writes, so a stale
  // logged write for a key the guest later deleted would resurrect the entry
  // (same-block create→delete left the item + footprint in the post-state).
  const stagedWrites: ({ key: Uint8Array; value: Uint8Array } | null)[] = [];
  const stagedWriteIdx = new Map<string, number>();
  const stagedDeletes: Uint8Array[] = [];
  const images = preImage ?? new Map<string, Uint8Array>();
  const infos = infoMap ?? new Map<string, Uint8Array>();
  const mTable = machines ?? new Map<number, { p: Uint8Array; u: any; i: number }>();
  const svcTab = accounts ?? new Map<bigint, ServiceAccount>();
  const initEnv = hydrateAccEnv(initAcc?.allocator?.env);

  const ioBuffer = new Uint8Array(0x20000); // 128 KiB, zeroed


  let used = 0;
  store.forEach(v => { used += v.length; });

  // get, put, del functions for storage
  const get = (k: Uint8Array) => store.get(keyStr(k));
  const put = (k: Uint8Array, v: Uint8Array) => {
    const s = keyStr(k);
    const old = store.get(s);
    if (old) used -= old.length;
    used += v.length;
    // COPY: v is typically a subarray VIEW into live PVM memory (readBytes returns
    // s.memory.subarray(...)). Storing the view aliases memory, so a later guest reuse
    // of that scratch buffer silently mutates this stored value. Store a copy.
    const vCopy = v.slice();
    store.set(s, vCopy);

    // accumulate staged writes (replace a prior write to the same key)
    const entry = { key: k.slice(), value: vCopy.slice() };
    const idx = stagedWriteIdx.get(s);
    if (idx !== undefined) {
      stagedWrites[idx] = entry;
    } else {
      stagedWriteIdx.set(s, stagedWrites.length);
      stagedWrites.push(entry);
    }

  };
  const del = (k: Uint8Array) => {
    const s = keyStr(k);
    const old = store.get(s);
    if (old) { used -= old.length; store.delete(s); }

    // tombstone any staged write for this key, then record the delete
    const idx = stagedWriteIdx.get(s);
    if (idx !== undefined) {
      stagedWrites[idx] = null;
      stagedWriteIdx.delete(s);
    }
    stagedDeletes.push(k.slice());

  };


  const getService = (id: bigint) => svcTab.get(id);
  const putService = (id: bigint, acct: ServiceAccount) => svcTab.set(id, acct);
  const hasService = (id: bigint) => svcTab.has(id);

  const xe: AccEnv = {
    deltas: cloneMap(initEnv?.deltas),
    currentServiceId: initEnv?.currentServiceId,
    root: initEnv?.root ?? 0n,
    managerId: initEnv?.managerId,
    designatorId: initEnv?.designatorId,
    assignersByCore: initEnv?.assignersByCore ? [...initEnv.assignersByCore] : undefined,
    deleted: cloneSet(initEnv?.deleted),
    designations: cloneMap(initEnv?.designations),
    designationsRaw: cloneU8(initEnv?.designationsRaw),
    assignServiceAccount: cloneMap(initEnv?.assignServiceAccount),
    assignCore: new Map(
      [...(initEnv?.assignCore ?? new Map<number, Uint8Array>())]
        .map(([idx, vec]) => [idx, vec.slice()]) // deep copy each Uint8Array
    ),
    designationEntries: new Map([...(initEnv?.designationEntries ?? new Map())]
      .map(([svcId, entry]) => [svcId, cloneEntry(entry)]))
  };

  const acc: AccumulateContext = { // acc(umulator) context
    allocator: {
      index: initAcc?.allocator?.index ?? 0n,
      env: xe,
      transfers: (initAcc?.allocator?.transfers ?? []).map(t => ({
        from: t.from, to: t.to, amount: t.amount, gasLimit: t.gasLimit, memo: t.memo.slice()
      })),
      providesSeen: new Map(
        [...(initAcc?.allocator?.providesSeen ?? new Map<bigint, Set<string>>())]
          .map(([sid, set]) => [sid, new Set(set)])
      ),
      provides: (initAcc?.allocator?.provides ?? []).map(p => ({ s: p.s, i: p.i.slice() })),
    },
    session: {
      yield: initAcc?.session?.yield,
      checkpoint: initAcc?.session?.checkpoint,
    }
  };

  if (process.env.JAM_DEBUG_HOST === "1" || process.env.JAM_DEBUG_ACC === "1") {
    console.log("[env] runInnerMachine override:", !!opts.runInnerMachine);
  }

  const runInnerMachineFinal =
    runInnerMachine ?? ((p, ic, gas, regs, u) => ({
      exit: ExitReasonType.Halt,
      nextIc: ic,
      gasRemaining: gas,
      regs,
      u
    }));



  return {
    hostMode,

    now: () => now,

    fetchVector: (v) => map.get(v) ?? null,

    ioBuffer,

    //only used when provided
    getStorage: get,
    putStorage: put,
    deleteStorage: del,

    getStagedStorageWrites: () => stagedWrites
      .filter((w): w is { key: Uint8Array; value: Uint8Array } => w !== null)
      .map(w => ({ key: w.key.slice(), value: w.value.slice() })),
    getStagedStorageDeletes: () => stagedDeletes.map(k => k.slice()),
    getAllStorageEntries: () =>
      Array.from(store.entries()).map(([hex, val]) => ({ key: keyU8(hex), value: val.slice() })),
    clearStaged: () => { stagedWrites.length = 0; stagedWriteIdx.clear(); stagedDeletes.length = 0; },

    // Deep-copy the staged storage layer for a ΩC checkpoint snapshot.
    snapshotStaged: () => ({
      store: new Map([...store].map(([k, v]) => [k, v.slice()])),
      stagedWrites: stagedWrites.map(w => w ? { key: w.key.slice(), value: w.value.slice() } : null),
      stagedWriteIdx: new Map(stagedWriteIdx),
      stagedDeletes: stagedDeletes.map(k => k.slice()),
      used,
    }),
    // Restore the staged storage layer to a snapshot (collapse-C to the checkpoint).
    restoreStaged: (snap: any) => {
      if (!snap) return;
      store.clear();
      for (const [k, v] of snap.store) store.set(k, (v as Uint8Array).slice());
      stagedWrites.length = 0;
      for (const w of snap.stagedWrites) stagedWrites.push(w ? { key: w.key.slice(), value: w.value.slice() } : null);
      stagedWriteIdx.clear();
      for (const [k, i] of snap.stagedWriteIdx) stagedWriteIdx.set(k, i);
      stagedDeletes.length = 0;
      for (const k of snap.stagedDeletes) stagedDeletes.push(k.slice());
      used = snap.used;
    },

    // GP ΩL: a service's lookup resolves against the TARGET service's own a_p only.
    // When a targetId is supplied, scope to that service's preimage dictionary; the legacy
    // global map remains the fallback only when no target is given (non-accumulate callers).
    // The STAGED account (xe.d) is consulted first so a same-block forget-expunge (which
    // stages a preimages map without the blob) makes the blob invisible per GP.
    lookupPreimage: (h, targetId) => {
      if (targetId !== undefined) {
        const stagedAcct = xe.deltas?.get(targetId) as any;
        if (stagedAcct?.preimages) return stagedAcct.preimages.get(keyStr(h));
        const acct = svcTab.get(targetId) as any;
        return acct?.preimages?.get(keyStr(h));
      }
      return images.get(keyStr(h));
    },
    historicalLookup: h => images.get(keyStr(h)), // refine
    getInfo: (id: bigint) => svcTab.get(id),
    encodeInfo: encodeInfoHelper,

    isFull: () => used > capBytes,

    getService,
    putService,
    hasService,

    exportOffset: expOff,
    exportSegments: expSegs ?? [],
    machineTable: mTable,
    runInnerMachine: runInnerMachineFinal,

    activationFee,

    acc,

    onPageFault: (addr, len, code) => {
      console.error(
        `[env/PageFault] addr=0x${addr.toString(16)} len=${len} code=${code}`
      );
    },

    // Indexed work items for fetch selectors 5/6
    workItemsList: opts.workItemsList,
    currentWorkItemIndex: opts.currentWorkItemIndex,
    // Indexed transfers for on_transfer fetch selectors 16/17
    transfersList: opts.transfersList,
    inputsList: opts.inputsList,

    // Host call counting for gas overhead (g=10 per call, B.5)
    hostCallCount: 0,
    incrementHostCallCount() { this.hostCallCount = (this.hostCallCount ?? 0) + 1; },

  };
}



