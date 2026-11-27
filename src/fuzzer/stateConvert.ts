/**
 * Conversion between State (trie/serialization layer) and BlockState (STF layer).
 *
 * State is the serialized form stored in the Merkle trie (D).
 * BlockState is the decomposed form expected by applyBlockStf (GP 6-13).
 */

import { State } from '../state/types';
import { BlockState, BlockInput } from '../stf/applyBlockStf';
import { Block } from '../types/types';
import { ServiceAccount } from '../state/serialization/codecs/service';
import { ServiceItem, ServiceInfoData, RecentBlocks } from '../stf/types';
import { Assignment } from '../stf/disputes/types';
import { CORES_COUNT, AUTH_POOL_MAX_SIZE, AUTH_QUEUE_SIZE, EPOCH_LENGTH } from '../consts';
import { hash } from '../utils/crypto';
import { toHex } from '../utils';
import { makeStateKey } from '../state/serialization/key';
import { concatAll, hexStringToBytes } from '../codecs/utils';
import { u32 } from 'scale-ts';

/**
 * Convert State (deserialized from trie KVs) to BlockState (for applyBlockStf).
 */
export function stateToBlockState(state: State): BlockState {
  // Decompose gamma into its sub-fields
  const { gamma_k, gamma_a, gamma_s, gamma_z } = state.gamma;

  // Decompose Statistics into individual arrays
  const stats = state.validatorStatistics;

  // Convert pendingReports { r: Report, t: number } -> Assignment { report, timeout }
  const rho: (Assignment | null)[] = (state.pendingReports ?? []).map((entry: any) => {
    if (entry === null || entry === undefined) return null;
    if (entry.r !== undefined) return { report: entry.r, timeout: entry.t };
    // Legacy format or already Assignment
    if (entry.report !== undefined) return entry;
    return null;
  });

  // Convert services Record<number, ServiceAccount> -> unified account objects.
  // Each STF expects a different account shape:
  //   - Preimages: { id, data: { preimages, lookup_meta } }
  //   - Accumulate: { id, data: { service, storage, preimages_blob, preimages_status } }
  //   - Reports/general: { id, data: { service: ServiceInfo } }
  // Build a union object that satisfies all at runtime via duck-typing.
  const servicesRecord = state.services as unknown as Record<number, ServiceAccount>;
  const accounts: ServiceItem[] = Object.entries(servicesRecord).map(([idStr, acct]) => {
    // Extract preimage blobs from raw C3 entries.
    // C3 entries store preimages, storage, and lookup data. For preimages,
    // h = blake2b(blob) and the C3 key contains H(h). We compute blake2b of each
    // C3 value and use it as the preimage hash for code lookup.
    const preimageBlobs: { hash: Uint8Array; blob: Uint8Array }[] = [];
    const rawC3 = acct._rawC3 ?? [];
    for (const [_key, value] of rawC3) {
      const blobHash = hash(value);
      preimageBlobs.push({ hash: blobHash, blob: value });
    }

    return {
      id: Number(idStr),
      data: {
        // Reports/general STF fields — populated from full header (GP 9.3)
        service: {
          version: 0,
          code_hash: acct.header.code_hash,
          balance: acct.header.balance,
          min_item_gas: acct.header.min_item_gas,
          min_memo_gas: acct.header.min_memo_gas,
          bytes: acct.header.storage_offset,     // D.2 position 4 = ao (octets)
          deposit_offset: acct.header.footprint,  // D.2 position 5 = af (free allowance)
          items: acct.header.items,
          creation_slot: acct.header.creation_slot,
          last_accumulation_slot: acct.header.accumulation_slot,
          parent_service: acct.header.parent_service,
        },
        // Preimages STF fields — populated from deserialized C3 data
        preimages: (acct.data?.preimages ?? []).map(([h, b]: [Uint8Array, Uint8Array]) => ({ hash: h, blob: b })),
        lookup_meta: (acct.data?.lookup ?? []).map(([idx, root]: [number, Uint8Array]) => ({ key: root, value: [] as Uint8Array[] })),
        // Accumulate STF fields — preimages_blob from C3 entries
        storage: acct.data?.storage ?? [],
        preimages_blob: preimageBlobs,
        preimages_status: [] as { hash: Uint8Array; length: number }[],
        _rawC3: rawC3, // carry raw C3 for lookup_meta reconstruction
      },
    } as unknown as ServiceItem;
  });

  return {
    // Safrole
    tau: state.timeslotIndex,
    eta: state.entropyPool,
    lambda: state.archivedValidators,
    kappa: state.curr_validators,
    gamma_k,
    gamma_a,
    gamma_s,
    gamma_z,
    iota: state.validatorQueue,
    post_offenders: state.judgements.offenders ?? [],

    // Authorizations — reshape flat arrays into per-core 2D arrays
    // α (auth_pools): flat array of hashes -> CORES_COUNT pools of up to AUTH_POOL_MAX_SIZE each
    // φ (auth_queues): flat CxQ hashes -> CORES_COUNT queues of AUTH_QUEUE_SIZE each
    auth_pools: reshapeAuthPools(state.authorization as unknown as Uint8Array[]),
    auth_queues: reshapeAuthQueues(state.coreQueue as unknown as Uint8Array[]),

    // History — State.recentBlocks is typed as BlockItem but decoded as RecentBlocks at runtime
    beta: state.recentBlocks as unknown as RecentBlocks,

    // Disputes
    psi: state.judgements,
    rho,

    // Reports
    avail_assignments: rho,
    curr_validators: state.curr_validators,
    prev_validators: state.archivedValidators,
    entropy: state.entropyPool,
    offenders: state.judgements.offenders ?? [],
    recent_blocks: state.recentBlocks as unknown as RecentBlocks,
    accounts,
    cores_statistics: stats.cores ?? [],
    services_statistics: stats.services ?? [],

    // Accumulate
    // ξ (accumulated) is stored in the trie in the same order as the STF outputs.
    // No reindexing needed — the STF's rotateAccumulated (shift+push) maintains
    // the sliding window directly, and the trie stores it as-is.
    slot: state.timeslotIndex,
    ready_queue: state.workReports,
    accumulated: state.workPackages,
    privileges: state.privilegedServices,
    statistics: stats.services ?? [],

    // Statistics
    vals_curr_stats: stats.vals_curr ?? [],
    vals_last_stats: stats.vals_last ?? [],
  };
}

/**
 * Merge BlockState back into State after STF processing.
 */
export function blockStateToState(blockState: BlockState, prevState: State): State {
  // Recompose gamma
  const gamma = {
    gamma_k: blockState.gamma_k,
    gamma_z: blockState.gamma_z,
    gamma_s: blockState.gamma_s,
    gamma_a: blockState.gamma_a,
  };

  // Recompose statistics
  const validatorStatistics = {
    vals_curr: blockState.vals_curr_stats,
    vals_last: blockState.vals_last_stats,
    cores: blockState.cores_statistics,
    services: blockState.services_statistics,
  };

  // Convert ServiceItem[] back to Record<number, ServiceAccount>
  // Rebuild _rawC3 from the post-accumulate account data (storage + preimages).
  const prevServices = prevState.services as unknown as Record<number, ServiceAccount>;
  const newServices: Record<number, ServiceAccount> = {};
  for (const item of blockState.accounts) {
    const prev = prevServices[item.id];
    const svc = item.data.service;
    const d = item.data as any;

    // Check if storage was modified by the STF (accumulate adds to data.storage)
    const storageEntries = d.storage ?? [];
    const preimBlobs = d.preimages_blob ?? d.preimage_blobs ?? [];
    // Only rebuild C3 if we have actual storage entries (not the empty default from stateToBlockState)
    const hasStorageChanges = storageEntries.length > 0 && storageEntries.some((e: any) => (e.key || e[0]) && (e.value || e[1]));
    const DBG_C3 = process.env.JAM_DEBUG_C3 === "1";
    if (hasStorageChanges && DBG_C3) {
      console.log(`[stateConvert] svc ${item.id}: rebuilding C3 from ${storageEntries.length} storage + ${preimBlobs.length} preimages`);
    }
    let rawC3: [Uint8Array, Uint8Array][] | undefined;

    if (hasStorageChanges) {
      // Start with existing _rawC3, add/update new storage entries from accumulate
      rawC3 = [...(prev?._rawC3 ?? [])];
      const svcIdBytes = u32.enc(item.id);
      if (DBG_C3) {
        console.log(`[stateConvert:C3] svc ${item.id}: existing _rawC3=${rawC3.length} entries`);
        for (const [rk, rv] of rawC3) console.log(`  [C3-existing] key=${toHex(rk)} val=${rv.length}B`);
      }

      for (const entry of storageEntries) {
        const storageKey = entry.key ?? entry[0];
        const storageValue = entry.value ?? entry[1];
        if (storageKey && storageValue) {
          // GP D.2: C(s, E₄(2³²-1) ⌢ k) — use FULL key k
          const h = concatAll(u32.enc(0xFFFF_FFFF), storageKey);
          const hashH = hash(h);
          const trieKey = makeStateKey(svcIdBytes, hashH);
          const trieKeyHex = toHex(trieKey);
          const existingIdx = rawC3.findIndex(([k]) => toHex(k) === trieKeyHex);
          if (DBG_C3) console.log(`  [C3-new] storageKey=${toHex(storageKey)} (${storageKey.length}B) val=${storageValue.length}B trieKey=${trieKeyHex} ${existingIdx >= 0 ? 'update idx=' + existingIdx : 'push'}`);
          if (existingIdx >= 0) {
            rawC3[existingIdx] = [trieKey, storageValue];
          } else {
            rawC3.push([trieKey, storageValue]);
          }
        }
      }
      if (DBG_C3) console.log(`[stateConvert:C3] svc ${item.id}: final _rawC3=${rawC3.length} entries`);
    } else {
      // Preserve _rawC3 from the account data (set by applyIntermediateChanges for NEW services)
      // or fall back to previous state's _rawC3
      rawC3 = (d._rawC3 && d._rawC3.length > 0) ? [...d._rawC3] : (prev?._rawC3 ? [...prev._rawC3] : undefined);
    }

    // Handle preimage changes from Preimages STF
    // If the account has new preimages (from the Preimages STF pushing to data.preimages),
    // create C3 entries for: 1) the preimage blob, 2) updated lookup status
    const preimages = d.preimages ?? [];
    const prevPreimages = prev?.data?.preimages ?? [];
    // SOLICIT/FORGET record their a_l status updates in preimage_requests/
    // preimages_status (applyIntermediateChanges), not lookup_meta. Fold those in so an
    // updated status (e.g. forget [t]→[t,now]) OVERRIDES the stale _rawC3 entry instead
    // of being dropped by chapters.ts's "already in _rawC3" dedup.
    // MERGE both sources (not either/or): a block whose preimages extrinsic seeds
    // lookup_meta for one (hash,len) must not drop the SAME service's accumulate-time
    // forget/solicit updates to OTHER entries. On a same-(hash,len) conflict the
    // preimage_requests entry wins — accumulate runs after the Preimages STF.
    const reqMeta: any[] = d.preimage_requests ?? d.preimages_status ?? [];
    const baseMeta: any[] = (d.lookup_meta && d.lookup_meta.length > 0) ? d.lookup_meta : [];
    const metaId = (m: any): string | undefined => {
      const kh = m?.key?.hash;
      if (kh === undefined) return undefined;
      const hb = kh instanceof Uint8Array ? kh : new Uint8Array(kh);
      return `${toHex(hb)}:${m.key.length ?? m.key.len ?? 0}`;
    };
    const reqIds = new Set(reqMeta.map(metaId).filter((x) => x !== undefined));
    const lookupMeta = [
      ...baseMeta.filter((m) => !reqIds.has(metaId(m) as string)),
      ...reqMeta,
    ];
    if (preimages.length > prevPreimages.length || lookupMeta.length > 0) {
      if (!rawC3) rawC3 = prev?._rawC3 ? [...prev._rawC3] : [];
      const svcIdBytes = u32.enc(item.id);

      // Add new preimage blob C3 entries
      for (const pi of preimages) {
        const piHash = pi.hash instanceof Uint8Array ? pi.hash : new Uint8Array(pi.hash);
        const piBlob = pi.blob instanceof Uint8Array ? pi.blob : new Uint8Array(pi.blob);
        // GP D.2: C(s, E₄(2³²-2) ⌢ h) ↦ p
        const h = concatAll(u32.enc(0xFFFF_FFFE), piHash);
        const hashH = hash(h);
        const trieKey = makeStateKey(svcIdBytes, hashH);
        const trieKeyHex = toHex(trieKey);
        const existingIdx = rawC3.findIndex(([k]) => toHex(k) === trieKeyHex);
        if (existingIdx < 0) {
          rawC3.push([trieKey, piBlob]);
        }
      }

      // Update lookup status C3 entries
      for (const meta of lookupMeta) {
        const metaKey = meta.key;
        const metaHash = metaKey.hash instanceof Uint8Array ? metaKey.hash : new Uint8Array(metaKey.hash);
        const metaLen = metaKey.length ?? metaKey.len ?? 0;
        // D.2
        const h = concatAll(u32.enc(metaLen), metaHash);
        const hashH = hash(h);
        const trieKey = makeStateKey(svcIdBytes, hashH);
        const trieKeyHex = toHex(trieKey);
        // Encode value: discriminator-prefixed u32 timeslot list
        const timeslots: number[] = (meta.value ?? []).map((v: any) => {
          if (v instanceof Uint8Array || ArrayBuffer.isView(v)) {
            return new DataView(v.buffer, v.byteOffset).getUint32(0, true);
          }
          return Number(v);
        });
        const valBytes = new Uint8Array(1 + timeslots.length * 4);
        valBytes[0] = timeslots.length;
        for (let i = 0; i < timeslots.length; i++) {
          valBytes[1 + i * 4] = timeslots[i] & 0xFF;
          valBytes[2 + i * 4] = (timeslots[i] >> 8) & 0xFF;
          valBytes[3 + i * 4] = (timeslots[i] >> 16) & 0xFF;
          valBytes[4 + i * 4] = (timeslots[i] >> 24) & 0xFF;
        }
        const existingIdx = rawC3.findIndex(([k]) => toHex(k) === trieKeyHex);
        if (existingIdx >= 0) {
          rawC3[existingIdx] = [trieKey, valBytes];
        } else {
          rawC3.push([trieKey, valBytes]);
        }
      }
    }

    // Prune committed C3 entries whose storage key was deleted during accumulate
    // (and not re-written this block), so we don't re-emit stale trie entries.
    const deletedRawKeys = (d._deletedStorageKeys ?? []) as Uint8Array[];
    if (rawC3 && deletedRawKeys.length > 0) {
      const svcIdBytes = u32.enc(item.id);
      const writtenTrie = new Set<string>();
      for (const entry of storageEntries) {
        const sk = entry.key ?? entry[0];
        if (sk) writtenTrie.add(toHex(makeStateKey(svcIdBytes, hash(concatAll(u32.enc(0xFFFF_FFFF), sk)))));
      }
      const deletedTrie = new Set<string>();
      for (const dk of deletedRawKeys) {
        const tk = toHex(makeStateKey(svcIdBytes, hash(concatAll(u32.enc(0xFFFF_FFFF), dk))));
        if (!writtenTrie.has(tk)) deletedTrie.add(tk);
      }
      if (deletedTrie.size > 0) {
        rawC3 = rawC3.filter(([k]) => !deletedTrie.has(toHex(k)));
      }
    }

    // Prune committed a_l + a_p C3 entries for preimages expunged by FORGET during
    // accumulate (GP 9.5: forget on [x,y] with y < t-D removes the lookup meta AND
    // the preimage blob). On the fuzzer rawC3 path these pre-existing entries are
    // invisible to the preimage_requests merge, so without an explicit prune they
    // are re-emitted (a_l key = E₄(z)⌢h, a_p blob key = E₄(2³²-2)⌢h; GP D.2). Skip a
    // key that was re-added this block (re-solicit / re-provide of the same (h,z)).
    const deletedPreKeys = (d._deletedPreimageKeys ?? []) as Array<{hash: Uint8Array, z: number}>;
    if (rawC3 && deletedPreKeys.length > 0) {
      const svcIdBytes = u32.enc(item.id);
      const keptTrie = new Set<string>(rawC3.map(([k]) => toHex(k)));
      const writtenPre = new Set<string>();
      for (const meta of lookupMeta) {
        const mk = meta.key;
        const mh = mk.hash instanceof Uint8Array ? mk.hash : new Uint8Array(mk.hash);
        const ml = mk.length ?? mk.len ?? 0;
        writtenPre.add(toHex(makeStateKey(svcIdBytes, hash(concatAll(u32.enc(ml), mh)))));
      }
      for (const pi of preimages) {
        const ph = pi.hash instanceof Uint8Array ? pi.hash : new Uint8Array(pi.hash);
        writtenPre.add(toHex(makeStateKey(svcIdBytes, hash(concatAll(u32.enc(0xFFFF_FFFE), ph)))));
      }
      const prunePre = new Set<string>();
      for (const dk of deletedPreKeys) {
        const dh = dk.hash instanceof Uint8Array ? dk.hash : new Uint8Array(dk.hash);
        const alKey = toHex(makeStateKey(svcIdBytes, hash(concatAll(u32.enc(dk.z), dh))));
        const apKey = toHex(makeStateKey(svcIdBytes, hash(concatAll(u32.enc(0xFFFF_FFFE), dh))));
        if (keptTrie.has(alKey) && !writtenPre.has(alKey)) prunePre.add(alKey);
        if (keptTrie.has(apKey) && !writtenPre.has(apKey)) prunePre.add(apKey);
      }
      if (prunePre.size > 0) {
        rawC3 = rawC3.filter(([k]) => !prunePre.has(toHex(k)));
      }
    }

    if (svc.balance !== undefined && process.env.JAM_DEBUG_ACC === "1") {
      console.log(`[blockStateToState] svc ${item.id}: svc.balance=${svc.balance} typeof=${typeof svc.balance}`);
    }
    newServices[item.id] = {
      header: {
        code_hash: svc.code_hash,
        balance: svc.balance,
        min_item_gas: svc.min_item_gas ?? 0n,
        min_memo_gas: svc.min_memo_gas ?? 0n,
        storage_offset: svc.bytes ?? 0n,         // ao (octets) -> GP D.2 position 4
        footprint: svc.deposit_offset ?? 0n,     // af (free allowance) -> GP D.2 position 5
        items: svc.items ?? 0,
        creation_slot: svc.creation_slot ?? 0,
        accumulation_slot: svc.last_accumulation_slot ?? 0,
        parent_service: svc.parent_service ?? 0,
      },
      data: {
        storage: hasStorageChanges ? storageEntries : (prev?.data?.storage ?? []),
        preimages: prev?.data?.preimages ?? [],
        lookup: prev?.data?.lookup ?? [],
        // Carry preimage_requests from accumulation (SOLICIT ledger mutations)
        preimage_requests: (d.preimage_requests?.length > 0) ? d.preimage_requests : undefined,
      },
      _rawC3: rawC3,
    };
  }

  const result = {
    // Keep 2D per-core arrays — AuthPoolsCodec and AuthQueueCodec expect 2D
    authorization: blockState.auth_pools as unknown as State['authorization'],
    coreQueue: blockState.auth_queues.flat() as unknown as State['coreQueue'],
    recentBlocks: blockState.beta as unknown as State['recentBlocks'],
    gamma,
    judgements: blockState.psi,
    entropyPool: blockState.eta,
    validatorQueue: blockState.iota,
    curr_validators: blockState.kappa,
    archivedValidators: blockState.lambda,
    pendingReports: (blockState.rho ?? []).map((entry: any) => {
      if (entry === null || entry === undefined) return null;
      // If already in { r, t } format (passthrough from deserialization)
      if (entry.r !== undefined) return entry;
      // Convert Assignment { report, timeout } -> PendingReport { r, t }
      if (entry.report) return { r: entry.report, t: entry.timeout ?? 0 };
      return null;
    }) as unknown as State['pendingReports'],
    timeslotIndex: blockState.tau,
    privilegedServices: blockState.privileges,
    validatorStatistics,
    workReports: blockState.ready_queue,
    // ξ (accumulated): stored directly as STF output, no reindexing
    workPackages: blockState.accumulated,
    services: newServices,
  } as State;

  // θ (chapter 16): use updated value from block STF if available, else carry forward
  result._theta_raw = blockState._theta_raw instanceof Uint8Array
    ? blockState._theta_raw
    : prevState._theta_raw;

  return result;
}

/**
 * Convert a fuzzer Block into BlockInput for applyBlockStf.
 */
export function blockToBlockInput(block: Block): BlockInput {
  return {
    header: block.header,
    extrinsic: block.extrinsic,
  };
}

/**
 * Reshape flat auth pool array into per-core 2D array.
 * α is encoded as a DiscriminatorCodec (variable-length list), but the STF
 * expects auth_pools[core] to be an array of hashes.
 *
 * If the flat array has C×P items, split into C chunks of P.
 * If it has ≤ AUTH_POOL_MAX_SIZE items, assume single-core or all pools identical.
 */
function reshapeAuthPools(flat: Uint8Array[]): Uint8Array[][] {
  if (flat.length === 0) {
    return Array.from({ length: CORES_COUNT }, () => []);
  }
  // If already 2D (runtime check), return as-is
  if (Array.isArray(flat[0]) && flat[0] instanceof Uint8Array === false) {
    return flat as unknown as Uint8Array[][];
  }
  const perCore = Math.ceil(flat.length / CORES_COUNT);
  const pools: Uint8Array[][] = [];
  for (let c = 0; c < CORES_COUNT; c++) {
    pools.push(flat.slice(c * perCore, (c + 1) * perCore));
  }
  return pools;
}

/**
 * Reshape flat auth queue array into per-core 2D array.
 * φ is C×Q items (cores × queue_size), encoded flat.
 */
function reshapeAuthQueues(flat: Uint8Array[]): Uint8Array[][] {
  if (flat.length === 0) {
    return Array.from({ length: CORES_COUNT }, () =>
      Array.from({ length: AUTH_QUEUE_SIZE }, () => new Uint8Array(32))
    );
  }
  // If already 2D, return as-is
  if (Array.isArray(flat[0]) && flat[0] instanceof Uint8Array === false) {
    return flat as unknown as Uint8Array[][];
  }
  const queuesPerCore = flat.length / CORES_COUNT;
  const queues: Uint8Array[][] = [];
  for (let c = 0; c < CORES_COUNT; c++) {
    queues.push(flat.slice(c * queuesPerCore, (c + 1) * queuesPerCore));
  }
  return queues;
}

