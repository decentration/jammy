
import { compareBytes, toHex } from "../../utils";
import { AccumulateEphemeral, AccumulateState } from "./types";
import { STORAGE_ENTRY_OVERHEAD } from "../../risc-pvm/interpreter/host/consts";
import { hash } from "../../utils/crypto";
import { u32 } from "scale-ts";
import { concatAll } from "../../codecs";
import { makeStateKey } from "../../state/serialization/key";


export function applyIntermediateChanges(
  state: AccumulateState,
  ephemerals: AccumulateEphemeral[],
  // allOutputs: any[],
  slot: number
): void {
  // Track bytes delta per service (positive = added, negative = removed)
  const bytesDelta = new Map<number, bigint>();
  const touched = new Set<number>();

  // Track storage item-count delta per service, derived from the SAME insert/update/delete
  // determination the bytes loop makes below. The old per-service items counting re-derived
  // "newness" via c3Lookup() alone, which only sees committed C3 entries — NOT storage keys
  // created by an EARLIER accumulate invocation of the same service within this block (those
  // land in acc.data.storage but never in _rawC3). That made a key written in invocation A
  // and re-written in invocation B count as "new" twice (a_i over-count). Sets keyed by hex
  // dedupe within an invocation; cross-invocation correctness comes from the storage/c3
  // existence checks in the write/delete loops. A key deleted then re-inserted nets to 0.
  const insertedItemKeys = new Map<number, Set<string>>();
  const removedItemKeys = new Map<number, Set<string>>();
  const markInserted = (sid: number, hexKey: string) => {
    (insertedItemKeys.get(sid) ?? insertedItemKeys.set(sid, new Set()).get(sid)!).add(hexKey);
  };
  const markRemoved = (sid: number, hexKey: string) => {
    (removedItemKeys.get(sid) ?? removedItemKeys.set(sid, new Set()).get(sid)!).add(hexKey);
  };

  // Helper: look up a storage value in C3 trie entries (for services with _rawC3)
  function c3Lookup(acc: any, storageKey: Uint8Array): Uint8Array | undefined {
    const rawC3 = acc.data?._rawC3;
    if (!rawC3 || rawC3.length === 0) return undefined;
    const h = concatAll(u32.enc(0xFFFFFFFF), storageKey.subarray(0, Math.min(storageKey.length, 32)));
    const hh = hash(h);
    const c3Hash = Buffer.from(hh.subarray(0, 27)).toString("hex");
    for (const [c3key, value] of rawC3) {
      const kh = new Uint8Array(27);
      kh[0] = c3key[1]; kh[1] = c3key[3]; kh[2] = c3key[5]; kh[3] = c3key[7];
      kh.set(c3key.subarray(8, 31), 4);
      if (Buffer.from(kh).toString("hex") === c3Hash) return value;
    }
    return undefined;
  }

  for (const ep of ephemerals) {
    const sid: number = ep.serviceId;
    const acc = state.accounts.find(a => a.id === sid);
    if (!acc) continue;

    let delta = 0n;

    // 1) apply storage deletes first - track bytes removed
    // For C3-backed (fuzzer) services, record raw deleted keys so the serializer
    // (blockStateToState) can prune the committed C3 entries — otherwise stale entries
    // are re-emitted. Only attach this field when _rawC3 exists so conformance accounts
    // (which deep-compare the structured post-state) are untouched.
    const isC3Backed = !!(acc.data as any)._rawC3 && (acc.data as any)._rawC3.length > 0;
    const deletedKeys: Uint8Array[] | undefined = isC3Backed
      ? ((acc.data as any)._deletedStorageKeys ??= [])
      : undefined;
    for (const k of ep.storageDeletes ?? []) {
      const hexKey = toHex(k);
      let existing = acc.data.storage.find(
        e => toHex(e.key) === hexKey
      );
      // Also check C3 for committed entries not in staged storage
      if (!existing) {
        const c3Val = c3Lookup(acc, k);
        if (c3Val) existing = { key: k, value: c3Val };
      }
      if (existing) {
        delta -= BigInt(existing.key.length + existing.value.length + STORAGE_ENTRY_OVERHEAD);
        // Deleting a key that genuinely existed (in staged storage or committed C3) removes
        // one storage item. If it was inserted earlier in THIS call, cancel that insert.
        if (insertedItemKeys.get(sid)?.has(hexKey)) insertedItemKeys.get(sid)!.delete(hexKey);
        else markRemoved(sid, hexKey);
      }
      acc.data.storage = acc.data.storage.filter(
        e => toHex(e.key) !== hexKey
      );
      deletedKeys?.push(k instanceof Uint8Array ? k : new Uint8Array(k));
    }

    // 2) apply storage writes (upsert) - track bytes added/changed
    for (const w of ep.storageWrites ?? []) {
      const hexKey = toHex(w.key);
      const idx = acc.data.storage.findIndex(
        e => toHex(e.key) === hexKey
      );
      if (idx >= 0) {
        // Update staged entry: adjust bytes delta
        const oldEntry = acc.data.storage[idx];
        delta -= BigInt(oldEntry.key.length + oldEntry.value.length);
        delta += BigInt(w.key.length + w.value.length);
        acc.data.storage[idx].value = w.value;
      } else {
        // Check if this key exists in C3 (committed storage from prior blocks)
        const c3Val = c3Lookup(acc, w.key);
        if (c3Val) {
          // Update C3 entry: only value size changes (key+overhead already counted)
          delta -= BigInt(c3Val.length);
          delta += BigInt(w.value.length);
        } else {
          // True insert: add key + value + overhead, and one new storage item. If this key
          // was deleted earlier in THIS call, the net effect is a value change (cancel the
          // pending removal) rather than a new item.
          delta += BigInt(w.key.length + w.value.length + STORAGE_ENTRY_OVERHEAD);
          if (removedItemKeys.get(sid)?.has(hexKey)) removedItemKeys.get(sid)!.delete(hexKey);
          else markInserted(sid, hexKey);
        }
        acc.data.storage.push({ key: w.key, value: w.value });
      }
    }

    if ((ep.storageWrites?.length ?? 0) + (ep.storageDeletes?.length ?? 0) > 0) {
      touched.add(sid);
      bytesDelta.set(sid, (bytesDelta.get(sid) ?? 0n) + delta);
    }
    // Account for ledger mutations in bytes delta
    // GP 9.8: a_o includes Σ(81 + z) for each lookup meta entry (h,z)
    const lm = (ep as any).ledgerMutations as Array<{hash: Uint8Array, z: number, value: Uint8Array | null, op?: string}> | undefined;
    if (lm && lm.length > 0) {
      let ledgerDelta = 0n;
      // For C3-backed (fuzzer) services, record raw expunged preimage keys (hash,z)
      // so the serializer (blockStateToState) can prune the committed a_l AND a_p
      // trie entries — otherwise the stale entries are re-emitted (mirror of
      // _deletedStorageKeys for storage). A forget-expunge of a pre-existing rawC3
      // preimage is invisible to the preimage_requests merge above (the entry was
      // never in that list), so without this the entries survive serialization.
      const deletedPre: Array<{hash: Uint8Array, z: number}> | undefined = isC3Backed
        ? ((acc.data as any)._deletedPreimageKeys ??= [])
        : undefined;
      for (const m of lm) {
        // GP 9.8: a_o counts 81+z per a_l KEY. Footprint changes only when the key
        // set changes (insert/delete), not on a value-only transition (e.g. forget
        // [x]→[x,t]). Fall back to value!==null for any untagged legacy record.
        const op = m.op ?? (m.value !== null ? "insert" : "delete");
        if (op === "insert") {
          ledgerDelta += BigInt(81 + m.z);
        } else if (op === "delete") {
          ledgerDelta -= BigInt(81 + m.z);
          deletedPre?.push({ hash: m.hash instanceof Uint8Array ? m.hash : new Uint8Array(m.hash), z: m.z });
        } // "update" → no a_o change
      }
      bytesDelta.set(sid, (bytesDelta.get(sid) ?? 0n) + ledgerDelta);
      touched.add(sid);
    }
  }

  // 3) Update counters for touched services
  for (const sid of touched) {
    const acc = state.accounts.find(a => a.id === sid)!;
    acc.data.storage.sort((a, b) => compareBytes(a.key, b.key));

    // GP 9.1: items = count of all storage/preimage/lookup entries
    // For services with C3 data (fuzzer traces), use header items + delta.
    // For services without C3 (conformance tests), count from staged storage.
    const rawC3 = acc.data?._rawC3;
    if (rawC3 && rawC3.length > 0) {
      // C3-backed: use existing header items + count new inserts - deletes.
      // Item deltas come from insertedItemKeys/removedItemKeys, populated during the write/
      // delete loops above using the SAME storage+C3 existence check as the bytes accounting.
      // This correctly excludes keys created by an earlier accumulate invocation of this
      // service in the same block (they live in acc.data.storage, not _rawC3) — the old
      // c3Lookup-only check re-counted such keys as new (a_i over-count). GP 9.8: a_s is a
      // dictionary keyed by storage key, so each distinct key is one item.
      const existingItems = Number(acc.data.service.items ?? 0);
      const newKeys = insertedItemKeys.get(sid) ?? new Set<string>();
      const delKeys = removedItemKeys.get(sid) ?? new Set<string>();
      let itemsDelta = newKeys.size - delKeys.size;
      // Count new preimage_request entries from SOLICIT
      // GP 9.8: a_i = 2·|a_l| + |a_s| — each lookup meta entry counts as 2 items
      const ep = ephemerals.find(e => e.serviceId === sid);
      const ledgerMuts = (ep as any)?.ledgerMutations as Array<{value: any, op?: string}> | undefined;
      if (ledgerMuts) {
        for (const m of ledgerMuts) {
          // GP 9.8: a_i = 2·|a_l| — each a_l KEY counts as 2 items. Only insert/delete
          // of the key changes the count; a value transition (forget [x]→[x,t]) does not.
          const op = m.op ?? (m.value !== null ? "insert" : "delete");
          if (op === "insert") itemsDelta += 2;
          else if (op === "delete") itemsDelta -= 2;
          // "update" → no a_i change
        }
      }
      acc.data.service.items = existingItems + itemsDelta;
      if (process.env.JAM_DEBUG_ITEMS === "1") {
        console.log(`[items] svc=${sid} existing=${existingItems} +newKeys=${newKeys.size} -delKeys=${delKeys.size} ledgerMuts=${(ledgerMuts?.length ?? 0)} => itemsDelta=${itemsDelta} final=${acc.data.service.items}`);
      }
    } else {
      // Non-C3: count from staged storage + preimages
      const storageCount = acc.data.storage.length;
      const data: any = acc.data;
      const preimageBlobs = data.preimage_blobs ?? data.preimages_blob ?? [];
      const preimageRequests = data.preimage_requests ?? data.preimages_status ?? [];
      acc.data.service.items = storageCount + preimageBlobs.length + preimageRequests.length;
    }

    // Apply bytes delta to existing service.bytes (preserve original encoding overhead)
    const delta = bytesDelta.get(sid) ?? 0n;
    const currentBytes = typeof acc.data.service.bytes === 'bigint'
      ? acc.data.service.bytes
      : BigInt(acc.data.service.bytes);
    acc.data.service.bytes = currentBytes + delta;

    acc.data.service.last_accumulation_slot = slot;
  }

  // 3b) Apply ledger mutations from SOLICIT/FORGET host calls
  // Only persists ACTUAL mutations tracked during PVM execution, not pre-existing entries.
  for (const ep of ephemerals) {
    const mutations = (ep as any).ledgerMutations as Array<{hash: Uint8Array, z: number, value: Uint8Array | null}> | undefined;
    if (process.env.JAM_DEBUG_ACC === "1") {
      console.log(`[applyIntermediate:ledger] svc=${ep.serviceId} mutations=${mutations?.length ?? 0}`);
      for (const m of mutations ?? []) {
        console.log(`  hash=${Buffer.from(m.hash).toString('hex')} z=${m.z} val=${m.value ? m.value.length + 'B' : 'DELETE'}`);
      }
    }
    if (!mutations || mutations.length === 0) continue;

    const acc = state.accounts.find(a => a.id === ep.serviceId);
    if (!acc) continue;

    const existing = acc.data.preimage_requests ?? acc.data.preimages_status ?? [];
    const merged = [...existing];

    for (const mut of mutations) {
      const idx = merged.findIndex((e: any) =>
        compareBytes(e.key.hash, mut.hash) === 0 && Number(e.key.length) === mut.z
      );

      if (mut.value === null) {
        // Deletion
        if (idx >= 0) merged.splice(idx, 1);
      } else {
        // Upsert: convert value bytes to timeslot array
        const timeslots: number[] = [];
        for (let i = 0; i + 7 < mut.value.length; i += 8) {
          let v = 0n;
          for (let j = 0; j < 8; j++) v |= BigInt(mut.value[i + j]) << BigInt(j * 8);
          timeslots.push(Number(v));
        }
        const entry = { key: { hash: mut.hash, length: mut.z }, value: timeslots };
        if (idx >= 0) {
          merged[idx] = entry;
        } else {
          merged.push(entry);
        }
      }
    }

    acc.data.preimage_requests = merged;
    acc.data.preimages_status = merged;
    touched.add(ep.serviceId);
  }

  // 4) Apply staged account updates (balance for existing, full account for NEW-created)
  for (const ep of ephemerals) {
    // GP B.9, 12.17: s's posterior is its own context, which starts from the transfer-credited
    // balance; a staged self-account already carries it, otherwise add it here
    if (ep.transferCredit && !ep.stagedAccountUpdates?.has(ep.serviceId)) {
      const self = state.accounts.find(a => a.id === ep.serviceId);
      if (self) self.data.service.balance = BigInt.asUintN(64, BigInt(self.data.service.balance) + ep.transferCredit);
    }
    if (ep.stagedAccountUpdates) {
      for (const [sid, acct] of ep.stagedAccountUpdates.entries()) {
        const existing = state.accounts.find(a => a.id === sid);
        if (existing) {
          // Update existing account balance
          existing.data.service.balance = acct.balance ?? 0n;
          // GP ΩU (upgrade, sel 19): a service may change its own code hash (c), min_item_gas (g)
          // and min_memo_gas (m). The staged ServiceAccount carries them as loaded from the
          // committed header for non-upgraders, so this is a no-op there.
          if (acct.gasAccumulate !== undefined)
            existing.data.service.min_item_gas = acct.gasAccumulate;
          if (acct.gasOnTransfer !== undefined)
            existing.data.service.min_memo_gas = acct.gasOnTransfer;
          if (typeof acct.rootCodeHash === "bigint")
            existing.data.service.code_hash = new Uint8Array(Buffer.from(acct.rootCodeHash.toString(16).padStart(64, "0"), "hex"));
        } else if (sid !== ep.serviceId) {
          // NEW-created service — build full AccountItem from PVM ServiceAccount
          const codeHashBytes = new Uint8Array(32);
          if (typeof acct.rootCodeHash === "bigint") {
            const hex = acct.rootCodeHash.toString(16).padStart(64, "0");
            for (let i = 0; i < 32; i++) codeHashBytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
          }
          // Build raw C3 entries for the new service's inner data
          const rawC3: [Uint8Array, Uint8Array][] = [];
          const svcBytes = u32.enc(sid);

          // Lookup storage entries from NEW handler: key = code_hash(32B) ⌢ label(4B LE)
          // GP D.1 a_l (lookup meta) C3 key: C3(s, H(E4(len) ⌢ fullCodeHash)) — same formula as
          // the solicit path (chapters.ts c3emit:preq). The label here IS the code length.
          if (acct.lookupStorage && acct.lookupStorage.size > 0) {
            for (const [keyHex, value] of acct.lookupStorage.entries()) {
              const keyBytes = Uint8Array.from(Buffer.from(keyHex, "hex"));
              // keyBytes = [code_hash(32), label(4)]
              const codeHash = keyBytes.subarray(0, 32);
              const labelBytes = keyBytes.subarray(32, 36); // 4 bytes LE = E4(len)
              const hInput = concatAll(labelBytes, codeHash); // E4(len) ⌢ full 32-byte hash
              const c3Key = makeStateKey(svcBytes, hash(hInput));
              // Value: encode empty timeslot list as [0] (length prefix 0)
              const c3Value = value.length > 0 ? value : new Uint8Array([0]);
              rawC3.push([c3Key, c3Value]);
            }
          }

          const newAccount: any = {
            id: sid,
            data: {
              service: {
                version: 0,
                code_hash: codeHashBytes,
                balance: acct.balance ?? 0n,
                min_item_gas: acct.gasAccumulate ?? 0n,
                min_memo_gas: acct.gasOnTransfer ?? 0n,
                bytes: (acct as any).storedOctets ?? 0n,        // a_o octets (incl. solicited code: 81+len)
                deposit_offset: (acct as any).freeAllowance ?? 0n, // a_f gratis
                items: (acct as any).storageItems ?? 0,         // a_i = 2·|a_l| (the solicited preimage)
                creation_slot: slot,
                last_accumulation_slot: 0,
                parent_service: ep.serviceId,
              },
              storage: [],
              preimages_blob: [],
              preimage_blobs: [],
              preimages_status: [],
              preimage_requests: [],
              _rawC3: rawC3,
            },
          };
          state.accounts.push(newAccount);
        }
      }
    }
  }

  // 5) Remove deleted services (from eject handler)
  const deletedIds = new Set<number>();
  for (const ep of ephemerals) {
    for (const id of ep.deletedServices ?? []) {
      deletedIds.add(id);
    }
  }
  if (deletedIds.size > 0) {
    state.accounts = state.accounts.filter(a => !deletedIds.has(a.id));
  }
}