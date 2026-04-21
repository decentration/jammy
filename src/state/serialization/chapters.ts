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
  console.log(`[serializeState pi] cores[0]:`, JSON.stringify(coresData[0], (k,v) => typeof v === 'bigint' ? v.toString() : v));
  console.log(`[serializeState pi] cores[1]:`, JSON.stringify(coresData[1], (k,v) => typeof v === 'bigint' ? v.toString() : v));
  const statsCore = CoresStatisticsCodec.enc(coresData);
  console.log(`[serializeState pi] statsCore (${statsCore.length}B):`, Buffer.from(statsCore).toString('hex'));
  const svcsData = state.validatorStatistics.services;
  console.log(`[serializeState pi] services:`, JSON.stringify(svcsData, (k,v) => typeof v === 'bigint' ? v.toString() : v));
  const statsSvc = ServicesStatisticsCodec.enc(svcsData);
  console.log(`[serializeState pi] statsSvc (${statsSvc.length}B):`, Buffer.from(statsSvc).toString('hex'));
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

    // δ outer mini-record  (row: C(255,s))
    const headerBytes = ServiceAccountHeaderCodec.enc(account.header);
    if (account.header.accumulation_slot !== 0 || account.header.creation_slot !== 0) {
      const tail = Array.from(headerBytes.slice(73, 89));
      console.log(`[serializeState δ] svc=${svc} creation=${account.header.creation_slot} accum=${account.header.accumulation_slot} tail=${tail.map(b => b.toString(16).padStart(2,'0')).join(' ')}`);
    }
    push(
      ChapterID.ServiceAccountsOuter,
      headerBytes,
      svc,
    );

    // If we have raw C3 trie entries (from deserialization), emit them directly.
    // The keys already contain H(h) and don't need re-hashing.
    if (account._rawC3 && account._rawC3.length > 0) {
      for (const [key, value] of account._rawC3) {
        out.push([key, value]);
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
        out.push([makeStateKey(svcBytes, hash(h)), value]);
      }

      // delta – preimages
      // h = E4(2^32-2) ⌢ preimageHash[1..29]
      for (const [pHash, blob] of account.data.preimages) {
        const h = concatAll(
          u32.enc(0xFFFF_FFFE),
          pHash.slice(1, 30)
        );
        out.push([makeStateKey(svcBytes, hash(h)), blob]);
      }

      // delta – lookup
      // h = E4(idx) ⌢ root[2..30]
      for (const [idx, root] of account.data.lookup) {
        const h = concatAll(
          u32.enc(idx),
          root.slice(2, 31)
        );
        out.push([makeStateKey(svcBytes, hash(h)), root]);
      }
    }
  }

  return out;
}