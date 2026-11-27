import { u32 } from 'scale-ts';
import { concatAll, EntropyBufferCodec, ValidatorsInfoCodec } from '../../codecs';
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
import { State } from '../types';
import { GammaCodec } from './codecs/GammaCodec';
import { PendingReportsCodec } from './codecs/PendingReportsCodec';
import { ServiceAccountHeaderCodec } from './codecs/service';
import { makeStateKey } from './key';
import { AccumulatedQueueCodec } from '../../stf/accumulate/codecs/AccumulatedQueueCodec';
import { hash } from '../../utils/crypto';


// Ordered by chapter ID from (D.2) in D1
export enum ChapterID {
  AuthorizationsPool      = 1,   // α (Core authorizations pool) alpha 
  AuthorizationQueue      = 2,   // φ (Authorization queue) phi
  RecentBlocks            = 3,   // β (Recent blocks info) beta
  Gamma                   = 4,   // γ (Gamma Safrole state, including sealing tickets, validator keys) gamma
  Judgments               = 5,   // ψ (Past judgments on reports/validators) psi
  Entropy                 = 6,   // η (Entropy accumulator) eta
  ValidatorsNext          = 7,   // ι (Validator keys for next epoch) iota
  ValidatorsCurrent       = 8,   // κ (Currently active validator keys) kappa
  ValidatorsPrev          = 9,   // λ (Validator keys active in previous epoch) lambda
  PendingReports          = 10,  // ρ (Pending reports per core) rho
  Timeslot                = 11,  // τ (Most recent block's timeslot) tau
  PrivilegedServices      = 12,  // χ (Privileged service indices) chi
  ValidatorStats          = 13,  // π (Validator activity statistics) pi
  ReadyQueue              = 14,  // ϑ (Accumulation queue) theta
  AccumulationHistory     = 15,  // ξ (Accumulation history) xi
  ServiceCodeMapping      = 16,  // θ (Service code mapping) theta

  ServiceAccountsOuter    = 255  // δ (Outer shell of service accounts) delta
}


/**
 * Serialize the entire state into an array of `[key,value]` pairs
 * ready to be Merklized.  Order strictly follows the protocol (D.2).
 */
export function serializeState(state: State): [Uint8Array, Uint8Array][] {
  const out: [Uint8Array, Uint8Array][] = [];

  // helper to push a key/value pair into the output array
  // and also hash the value to create the key for the next chapter
  const push = (chapter: ChapterID, bytes: Uint8Array, svc?: number) => {
    out.push([makeStateKey(chapter, svc), bytes]);
  };

  push(ChapterID.AuthorizationsPool,        AuthPoolsCodec.enc(state.authorization as any));   // alpha α  Authorisations pool
  push(ChapterID.AuthorizationQueue,        AuthQueueCodec.enc(state.coreQueue));      // phi φ  Authorisation queue
  push(ChapterID.RecentBlocks,              RecentBlocksCodec.enc(state.recentBlocks as any));   // beta β  Recent blocks
  push(ChapterID.Gamma,                     GammaCodec.enc(state.gamma)); // gamma γ Gamma Codec
  push(ChapterID.Judgments,                 RecordsCodec.enc(state.judgements));   // psi ψ  Judgements
  push(ChapterID.Entropy,                   EntropyBufferCodec.enc(state.entropyPool));   // eta η  Entropy
  push(ChapterID.ValidatorsNext,            ValidatorsInfoCodec.enc(state.validatorQueue)); // iota ι  Validators-next
  push(ChapterID.ValidatorsCurrent,         ValidatorsInfoCodec.enc(state.curr_validators));   //kappa  κ  Validators-current
  push(ChapterID.ValidatorsPrev,            ValidatorsInfoCodec.enc(state.archivedValidators));   // lambda λ  Validators-previous
  push(ChapterID.PendingReports,            PendingReportsCodec.enc(state.pendingReports));  // rho ρ  Pending reports
  push(ChapterID.Timeslot,                  TimeSlotCodec.enc(state.timeslotIndex));   // tau τ  Timeslot
  push(ChapterID.PrivilegedServices,        PrivilegesCodec.enc(state.privilegedServices));   // chi χ  Privileged services
  // D.2
  // StatisticsCodec encodes vals_curr + vals_last; append cores + services
  const statsFlat = StatisticsCodec.enc({
    vals_curr_stats: state.validatorStatistics.vals_curr,
    vals_last_stats: state.validatorStatistics.vals_last,
  });
  const coresData = state.validatorStatistics.cores;
  const statsCore = CoresStatisticsCodec.enc(coresData);
  const svcsData = state.validatorStatistics.services;
  const statsSvc = ServicesStatisticsCodec.enc(svcsData);
  push(ChapterID.ValidatorStats, concatAll(statsFlat, statsCore, statsSvc));   // pi Statistics
  push(ChapterID.ReadyQueue,                ReadyQueueCodec.enc(state.workReports));   // theta ϑ  Ready queue
  push(ChapterID.AccumulationHistory,       AccumulatedQueueCodec.enc(state.workPackages));   // chi ξ  Accumulation history

  // θ — service code mapping: raw passthrough until proper codec is implemented
  const thetaRaw = state._theta_raw;
  if (thetaRaw instanceof Uint8Array) {
    push(ChapterID.ServiceCodeMapping, thetaRaw);
  }

  // 255
  for (const [svcIdStr, account] of Object.entries(state.services)) {
    const svc = Number(svcIdStr);

    // δ outer mini-record (row: C(255,s))
    const headerBytes = ServiceAccountHeaderCodec.enc(account.header);
    push(
      ChapterID.ServiceAccountsOuter,
      headerBytes,
      svc,
    );

    // If we have raw C3 trie entries (from deserialization), emit them directly.
    // The keys already contain H(h) and don't need re-hashing.
    if (account._rawC3 && account._rawC3.length > 0) {
      // Build a set of existing C3 hash heads for dedup
      const existingC3Keys = new Set<string>();
      for (const [key, value] of account._rawC3) {
        out.push([key, value]);
        existingC3Keys.add(Buffer.from(key).toString('hex'));
      }

      // Also emit C3 entries for NEW storage writes not in raw C3
      // (added by PVM WRITE during accumulation via applyIntermediateChanges)
      // Storage entries may be [key, value] tuples or {key, value} objects (mixed format)
      const svcBytes = u32.enc(svc);
      for (const entry of (account.data.storage ?? [])) {
        const key = Array.isArray(entry) ? entry[0] : entry.key;
        const value = Array.isArray(entry) ? entry[1] : entry.value;
        if (!key || !value) continue;
        const h = concatAll(u32.enc(0xFFFF_FFFF), key);
        const c3Key = makeStateKey(svcBytes, hash(h));
        if (!existingC3Keys.has(Buffer.from(c3Key).toString('hex'))) {
          if (process.env.JAM_DEBUG_C3 === "1") console.log(`[c3emit:storage] svc=${svc} key=${Buffer.from(c3Key).toString('hex').slice(0,12)} vlen=${value.length}`);
          out.push([c3Key, value]);
        }
      }

      // Also emit C3 entries for NEW preimages not in raw C3
      for (const entry of (account.data.preimages ?? [])) {
        const pHash = Array.isArray(entry) ? entry[0] : entry.hash;
        const blob = Array.isArray(entry) ? entry[1] : entry.blob;
        if (!pHash || !blob) continue;
        const h = concatAll(u32.enc(0xFFFF_FFFE), pHash.slice(1, 30));
        const c3Key = makeStateKey(svcBytes, hash(h));
        if (!existingC3Keys.has(Buffer.from(c3Key).toString('hex'))) {
          if (process.env.JAM_DEBUG_C3 === "1") console.log(`[c3emit:preimage] svc=${svc} key=${Buffer.from(c3Key).toString('hex').slice(0,12)} vlen=${blob.length}`);
          out.push([c3Key, blob]);
        }
      }

      // Also emit C3 entries for NEW lookups not in raw C3
      for (const entry of (account.data.lookup ?? [])) {
        const idx = Array.isArray(entry) ? entry[0] : entry.idx;
        const root = Array.isArray(entry) ? entry[1] : entry.root;
        if (idx === undefined || !root) continue;
        const h = concatAll(u32.enc(idx), root.slice(2, 31));
        const c3Key = makeStateKey(svcBytes, hash(h));
        if (!existingC3Keys.has(Buffer.from(c3Key).toString('hex'))) {
          if (process.env.JAM_DEBUG_C3 === "1") console.log(`[c3emit:lookup] svc=${svc} idx=${idx} key=${Buffer.from(c3Key).toString('hex').slice(0,12)} vlen=${root.length}`);
          out.push([c3Key, root]);
        }
      }

      // Also emit C3 entries for NEW preimage_requests (lookup meta) not in raw C3
      // GP D.1: C3(s, H(E4(blobLength) ⌢ fullHash)) — key from blob length and FULL hash
      for (const entry of (account.data.preimage_requests ?? account.data.preimages_status ?? [])) {
        const reqHash = entry.key?.hash;
        const reqLen = entry.key?.length;
        if (!reqHash || reqLen === undefined) continue;
        const hashBytes = reqHash instanceof Uint8Array ? reqHash : new Uint8Array(reqHash);
        const h = concatAll(u32.enc(Number(reqLen)), hashBytes);
        const c3Key = makeStateKey(svcBytes, hash(h));
        if (!existingC3Keys.has(Buffer.from(c3Key).toString('hex'))) {
          // Value: encode timeslot array — empty = [0x00], non-empty = timeslot u32 LE values
          const timeslots: number[] = entry.value ?? [];
          const val = timeslots.length === 0
            ? new Uint8Array([0])  // empty solicitation: 0x00 discriminator
            : (() => {
                const buf = new Uint8Array(timeslots.length * 4);
                const dvv = new DataView(buf.buffer);
                for (let i = 0; i < timeslots.length; i++) dvv.setUint32(i * 4, timeslots[i], true);
                return buf;
              })();
          if (process.env.JAM_DEBUG_C3 === "1") console.log(`[c3emit:preq] svc=${svc} key=${Buffer.from(c3Key).toString('hex').slice(0,12)} vlen=${val.length}`);
          out.push([c3Key, val]);
        }
      }
    } else {
      // Reconstruct C3 keys from structured inner data (GP D.1)
      const svcBytes = u32.enc(svc);

      // delta - storage inner mini records d_s
      // D.2: C(s, E₄(2³²-1) ⌢ k) — use FULL key k
      for (const [key, value] of account.data.storage) {
        const h = concatAll(
          u32.enc(0xFFFF_FFFF),
          key
        );
        const ck = makeStateKey(svcBytes, hash(h));
        if (process.env.JAM_DEBUG_C3 === "1") console.log(`[c3struct:storage] svc=${svc} ck=${Buffer.from(ck).toString('hex').slice(0,12)} keyLen=${key.length} keyHead=${Buffer.from(key.subarray(0,8)).toString('hex')} vlen=${value.length}`);
        out.push([ck, value]);
      }

      // delta – preimages
      // h = E4(2^32-2) ⌢ preimageHash[1..29]
      for (const [pHash, blob] of account.data.preimages) {
        const h = concatAll(
          u32.enc(0xFFFF_FFFE),
          pHash.slice(1, 30)
        );
        const ck = makeStateKey(svcBytes, hash(h));
        if (process.env.JAM_DEBUG_C3 === "1") console.log(`[c3struct:preimage] svc=${svc} ck=${Buffer.from(ck).toString('hex').slice(0,12)} pHashLen=${pHash.length} pHashHead=${Buffer.from(pHash.subarray(0,8)).toString('hex')} vlen=${blob.length}`);
        out.push([ck, blob]);
      }

      // delta – lookup
      // h = E4(idx) ⌢ root[2..30]
      for (const [idx, root] of account.data.lookup) {
        const h = concatAll(
          u32.enc(idx),
          root.slice(2, 31)
        );
        const ck = makeStateKey(svcBytes, hash(h));
        if (process.env.JAM_DEBUG_C3 === "1") console.log(`[c3struct:lookup] svc=${svc} ck=${Buffer.from(ck).toString('hex').slice(0,12)} idx=${idx} rootLen=${root.length} rootHead=${Buffer.from(root.subarray(0,8)).toString('hex')} vlen=${root.length}`);
        out.push([ck, root]);
      }
    }
  }

  return out;
}