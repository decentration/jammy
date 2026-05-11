/**
 * Deserialize state from 31-byte keyed key-value pairs (GP Appendix D).
 *
 * This is the reverse of serializeState() in chapters.ts.
 * Used by the fuzzer's Initialize message to reconstruct State from genesis KVs.
 *
 * Key format (D.1):
 *   C1(i)    → [i, 0, 0, ..., 0]           — singleton chapters 1-15
 *   C2(i, s) → [i, n0, 0, n1, 0, n2, 0, n3, 0, 0, ...] — service account headers (chapter 255)
 *   C3(s, h) → [n0, n1, n2, n3, h0, ..., h26]           — service inner data (storage/preimages/lookup)
 */

import { u32 } from 'scale-ts';
import { EntropyBufferCodec, ValidatorsInfoCodec } from '../../codecs';
import { RecentBlocksCodec } from '../../stf/history/codecs/RecentBlocksCodec';
import { AuthPoolsCodec } from '../../codecs/AuthPools/AuthPoolsCodec';
import { PrivilegesCodec } from '../../stf/accumulate/codecs/PrivilegesCodec';
import { ReadyQueueCodec } from '../../stf/accumulate/codecs/ReadyQueueCodec';
import { AuthQueueCodec } from '../../stf/authorizations/codecs/AuthQueues/AuthQueueCodec';
import { RecordsCodec } from '../../stf/disputes/codecs/RecordsCodec';
import { TimeSlotCodec } from '../../stf/safrole/types';
import { StatisticsCodec } from '../../stf/statistics/codecs/StatisticsCodec';
import { CoresStatisticsCodec } from '../../codecs/CoresStatisticsCodec';
import { ServicesStatisticsCodec } from '../../codecs/ServicesStatisticsCodec';
import { decodeWithBytesUsed } from '../../codecs';
import { State } from '../types';
import { GammaCodec } from './codecs/GammaCodec';
import { PendingReportsCodec } from './codecs/PendingReportsCodec';
import { ServiceAccountHeaderCodec, ServiceAccountHeader, ServiceAccount, ServiceInnerData } from './codecs/service';
import { AccumulatedQueueCodec } from '../../stf/accumulate/codecs/AccumulatedQueueCodec';
import { ChapterID } from './chapters';
import { blake2b } from 'blakejs';

/**
 * C3(s, h) key format (GP D.1):
 *   [n0, a0, n1, a1, n2, a2, n3, a3, a4, a5, ..., a26]
 *   where n = E4(s) and a = H(h)
 *
 * Service index bytes are INTERLEAVED with hash bytes in the first 8 positions:
 *   svc bytes at positions [0, 2, 4, 6]
 *   hash bytes at positions [1, 3, 5, 7, 8, 9, ..., 30]
 *
 * C2(i, s) key format:
 *   [i, n0, 0, n1, 0, n2, 0, n3, 0, 0, ...]
 *   where n = E4(s)
 *   svc bytes at positions [1, 3, 5, 7]
 */

/**
 * Extract the C2 service index from a 31-byte key.
 */
function extractC2ServiceIndex(key: Uint8Array): number {
  const n = new Uint8Array(4);
  n[0] = key[1];
  n[1] = key[3];
  n[2] = key[5];
  n[3] = key[7];
  return u32.dec(n);
}

/**
 * Extract the C3 service index from a 31-byte key.
 * Service index bytes are at interleaved positions [0, 2, 4, 6].
 */
function extractC3ServiceIndex(key: Uint8Array): number {
  const n = new Uint8Array(4);
  n[0] = key[0];
  n[1] = key[2];
  n[2] = key[4];
  n[3] = key[6];
  return u32.dec(n);
}

/**
 * Extract the hash portion from a C3 key.
 * Hash bytes a = H(h) are at positions [1, 3, 5, 7, 8, 9, ..., 30].
 * Returns 27 bytes: a0..a26.
 */
function extractC3Hash(key: Uint8Array): Uint8Array {
  const hash = new Uint8Array(27);
  hash[0] = key[1];
  hash[1] = key[3];
  hash[2] = key[5];
  hash[3] = key[7];
  // bytes 8..30 are contiguous hash bytes a4..a26
  hash.set(key.subarray(8, 31), 4);
  return hash;
}

/**
 * Determine the inner data type from a C3 key.
 * The hash a = H(h) where h = concat(E4(marker), ...).
 * We check the hash bytes to classify, but since H(h) is a hash we can't
 * directly read the marker. Instead, the protocol uses different h values:
 * - Storage:  h = E4(2^32-1) ⌢ storageKey[0..29]
 * - Preimage: h = E4(2^32-2) ⌢ preimageHash[1..29]
 * - Lookup:   h = E4(idx) ⌢ root[2..30]
 *
 * Since a = H(h) is a hash, we can't distinguish types from the trie key alone.
 * The type classification must be done at a higher level using the original data.
 *
 * For deserialization from fuzzer KVs, we store all C3 entries as raw
 * (key, value) pairs and rely on the value format to distinguish types.
 */
function classifyC3FromValue(value: Uint8Array): "storage" | "preimage" | "lookup" {
  // Heuristic: lookup values are exactly 32 bytes and encode a timeslot list,
  // preimage values are blobs, storage values are arbitrary.
  // For now, we can't reliably distinguish — store as raw.
  return "storage"; // default; will be refined
}

/**
 * Check if a key is C1 (chapter singleton): byte 0 is chapter, rest are zeros.
 */
function isC1Key(key: Uint8Array): boolean {
  for (let i = 1; i < key.length; i++) {
    if (key[i] !== 0) return false;
  }
  return true;
}

/**
 * Check if a key is C2 (chapter 255 + service index).
 * C2: [255, n0, 0, n1, 0, n2, 0, n3, 0, 0, ...]
 * Positions 2, 4, 6 are zero-padded between the interleaved svc bytes.
 * Positions 8+ are all zeros.
 */
function isC2Key(key: Uint8Array): boolean {
  if (key[0] !== 255) return false;
  // Check zero padding at positions 2, 4, 6
  if (key[2] !== 0 || key[4] !== 0 || key[6] !== 0) return false;
  // Check positions 8+ are all zeros
  for (let i = 8; i < key.length; i++) {
    if (key[i] !== 0) return false;
  }
  return true;
}

/**
 * Deserialize an array of [key, value] pairs into a State object.
 *
 * The input keys are 31 bytes (the protocol uses 31-byte keys; the 32nd byte
 * is dropped or was never present in the wire format).
 */
/**
 * Deserialize an array of [key, value] pairs into a State object.
 *
 * The input keys are 31 bytes (GP D.1 key format).
 *
 * Classification order matters:
 *   1. C2 (byte 0 = 255, interleaved svc index, rest zeros) — checked first
 *   2. C1 (byte 0 = chapter, rest ALL zeros) — checked second
 *   3. C3 (everything else) — service inner data with interleaved svc/hash
 */
export function deserializeState(kvs: [Uint8Array, Uint8Array][]): State {
  const partial: Partial<State> = {};

  // Raw key-value pairs for C3 entries, grouped by service ID
  // We store the full trie key + value since C3 keys contain H(h) and
  // we can't reverse the hash to classify storage vs preimage vs lookup
  const serviceHeaders = new Map<number, ServiceAccountHeader>();
  const serviceC3Entries = new Map<number, [Uint8Array, Uint8Array][]>();

  for (const [key, value] of kvs) {
    // 1. Check C2 first (chapter 255 + service index)
    if (isC2Key(key)) {
      const svcId = extractC2ServiceIndex(key);
      serviceHeaders.set(svcId, ServiceAccountHeaderCodec.dec(value));
      continue;
    }

    // 2. Check C1 (singleton chapters 1-16)
    if (isC1Key(key)) {
      const chapterId = key[0];
      switch (chapterId) {
        case ChapterID.AuthorizationsPool:
          partial.authorization = AuthPoolsCodec.dec(value) as any;
          break;
        case ChapterID.AuthorizationQueue:
          partial.coreQueue = AuthQueueCodec.dec(value);
          break;
        case ChapterID.RecentBlocks:
          partial.recentBlocks = RecentBlocksCodec.dec(value) as any;
          break;
        case ChapterID.Gamma:
          partial.gamma = GammaCodec.dec(value);
          break;
        case ChapterID.Judgments:
          partial.judgements = RecordsCodec.dec(value);
          break;
        case ChapterID.Entropy:
          partial.entropyPool = EntropyBufferCodec.dec(value);
          break;
        case ChapterID.ValidatorsNext:
          partial.validatorQueue = ValidatorsInfoCodec.dec(value);
          break;
        case ChapterID.ValidatorsCurrent:
          partial.curr_validators = ValidatorsInfoCodec.dec(value);
          break;
        case ChapterID.ValidatorsPrev:
          partial.archivedValidators = ValidatorsInfoCodec.dec(value);
          break;
        case ChapterID.PendingReports:
          partial.pendingReports = PendingReportsCodec.dec(value);
          break;
        case ChapterID.Timeslot:
          partial.timeslotIndex = TimeSlotCodec.dec(value);
          break;
        case ChapterID.PrivilegedServices:
          partial.privilegedServices = PrivilegesCodec.dec(value);
          break;
        case ChapterID.ValidatorStats: {
          // D.2
          // Decode vals_curr + vals_last first, then cores + services
          const { value: flat, bytesUsed: flatUsed } = decodeWithBytesUsed(StatisticsCodec, value);
          let statsOffset = flatUsed;
          const { value: cores, bytesUsed: coresUsed } = decodeWithBytesUsed(CoresStatisticsCodec, value.slice(statsOffset));
          statsOffset += coresUsed;
          const { value: services, bytesUsed: _svcUsed } = decodeWithBytesUsed(ServicesStatisticsCodec, value.slice(statsOffset));
          partial.validatorStatistics = {
            vals_curr: flat.vals_curr_stats,
            vals_last: flat.vals_last_stats,
            cores,
            services,
          };
          break;
        }
        case ChapterID.ReadyQueue:
          partial.workReports = ReadyQueueCodec.dec(value);
          break;
        case ChapterID.AccumulationHistory:
          partial.workPackages = AccumulatedQueueCodec.dec(value);
          break;
        case ChapterID.ServiceCodeMapping:
          // θ — store raw encoding for passthrough
          partial._theta_raw = value;
          break;
        default:
          console.warn(`[deserializeState] Unknown C1 chapter ${chapterId}`);
      }
      continue;
    }

    // 3. C3 key — service inner data
    // Service index bytes at interleaved positions [0, 2, 4, 6]
    const svcId = extractC3ServiceIndex(key);
    if (!serviceC3Entries.has(svcId)) serviceC3Entries.set(svcId, []);
    serviceC3Entries.get(svcId)!.push([key, value]);
  }

  // Assemble service accounts
  // Note: C3 entries contain H(h) in the key, so we can't distinguish
  // storage/preimage/lookup from the key alone. For the state root computation,
  // we just need to re-serialize these entries back to the same trie keys.
  // We store them as raw key-value pairs that can be re-emitted directly.
  const services: Record<number, ServiceAccount> = {};

  // Gather all service IDs from both headers and C3 entries
  const allSvcIds = new Set([...serviceHeaders.keys(), ...serviceC3Entries.keys()]);

  for (const svcId of allSvcIds) {
    const header: ServiceAccountHeader = serviceHeaders.get(svcId) ?? {
      code_hash: new Uint8Array(32), 
      balance: 0n,
      min_item_gas: 0n, 
      min_memo_gas: 0n, 
      storage_offset: 0n, 
      footprint: 0n,
      items: 0, 
      creation_slot: 0, 
      accumulation_slot: 0, 
      parent_service: 0,
    };
    const c3s = serviceC3Entries.get(svcId) ?? [];

    // C3 entries contain H(h) in the key. Storage reads must go through the
    // trie using C3 key computation: READ(key) -> compute h = E4(0xFFFFFFFF) concat key, 
    // then C3(svcId, h), and look up in the raw C3 map.
    // We can't recover the original storage key from H(h), so we store C3 entries
    // as a map from H(h) -> value for fast lookup during PVM execution.
    const data: ServiceInnerData = {
      storage: [],
      preimages: [],
      lookup: [],
    };
    services[svcId] = { header, data, _rawC3: c3s };
  }

  partial.services = services;

  return partial as State;
}
