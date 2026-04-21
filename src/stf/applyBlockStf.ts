/**
 * Unified Block STF Orchestrator
 *
 * Chains all 9 individual STFs in correct GP order (sections 6-13):
 *   1. Safrole        — entropy, tickets, validators
 *   2. Authorizations — core authorization pools
 *   3. Preimages      — service code/data lookup
 *   4. Disputes       — fraud reporting
 *   5. Assurances     — validator attestations
 *   6. Reports        — work package guarantees
 *   7. Accumulate     — service work execution
 *   8. Statistics     — performance tracking
 *   9. History        — block history (runs last, needs accumulate_root)
 *
 * The orchestrator slices the full state into each STF's expected preState shape,
 * calls the STF, then merges the postState back.
 */

import { applySafroleStf } from './safrole/applySafroleStf';
import { applyAuthorizationsStf } from './authorizations/applyAuthorizationsStf';
import { applyPreimagesStf } from './preimages/applyPreimagesStf';
import { applyDisputesStf } from './disputes/applyDisputesStf';
import { applyAssurancesStf } from './assurances/applyAssurancesStf';
import { applyReportsStf } from './reports/applyReportsStf';
import { applyAccumulateStf } from './accumulate/applyAccumulateStf';
import { applyStatsStf } from './statistics/applyStatsStf';
import { applyHistoryStf } from './history/applyHistoryStf';

import { ValidatorInfo, RecentBlocks, ServiceItem, WorkPackage } from './types';
import { TicketsMark, BandersnatchRingRoot, Ticket, Preimage, Guarantee, Assurance, Dispute, CoresActivityRecord, ServicesStatisticsMapEntry, Header } from '../types/types';
import { TicketsOrKeys, SafroleOutput, EpochMark } from './safrole/types';
import { DisputesRecords, Assignment, DisputesOutput } from './disputes/types';
import { ReadyQueue, AccumulatedQueue, Privileges, AccumulateOutput, ServicesStatistics, Accounts, Reports } from './accumulate/types';
import { PerformanceRecord } from './statistics/types';
import { PreimagesOutput, AccountsMapEntry } from './preimages/types';
import { ReportsOutput, Entropy } from './reports/types';
import { Output as AssurancesOutput } from './types';
import { CORES_COUNT, AUTH_QUEUE_SIZE } from '../consts';
import { HeaderCodec } from '../codecs/HeaderCodec';
import { hash } from '../utils/crypto';
import { toHex } from '../utils';
import { ietfVrfOutput } from '../ffi/ring-vrf-ffi/ring_vrf_ffi';
import { concatAll } from '../codecs/utils';
import { makeStateKey } from '../state/serialization/key';
import { u32 } from 'scale-ts';
import { WG } from '../risc-pvm/interpreter/host/consts';

// Full block state — Each STF expects a subset of these fields as its preState.
export interface BlockState {
  // Safrole
  tau: number;                                  // τ — timeslot
  eta: Uint8Array[];                            // η — entropy pool (4 x 32 bytes)
  lambda: ValidatorInfo[];                      // λ — archived validators
  kappa: ValidatorInfo[];                       // κ — current validators
  gamma_k: ValidatorInfo[];                     // γ_k — validator keys
  gamma_a: TicketsMark[];                       // γ_a — winning tickets
  gamma_s: TicketsOrKeys;                       // γ_s — tickets or keys
  gamma_z: BandersnatchRingRoot;                // γ_z — ring root (144 bytes)
  iota: ValidatorInfo[];                        // ι — validator queue
  post_offenders: Uint8Array[];                 // offenders list

  // Authorizations
  auth_pools: Uint8Array[][];                   // φ — core authorization pools
  auth_queues: Uint8Array[][];                  // authorization queues

  // History
  beta: RecentBlocks;                           // β — recent blocks

  // Disputes
  psi: DisputesRecords;                         // ψ — judgements/dispute records
  rho: (Assignment | null)[];                   // ρ — pending reports / avail assignments

  // Reports
  avail_assignments: (Assignment | null)[];     // availability assignments
  curr_validators: ValidatorInfo[];             // current validators (shared)
  prev_validators: ValidatorInfo[];             // previous validators
  entropy: Uint8Array[];                        // entropy (for reports)
  offenders: Uint8Array[];                      // offender list (Ed25519Public[])
  recent_blocks: RecentBlocks;                  // recent blocks (for reports)
  accounts: ServiceItem[];                      // δ — service accounts
  cores_statistics: CoresActivityRecord[];      // per-core statistics
  services_statistics: ServicesStatisticsMapEntry[]; // per-service statistics

  // Accumulate
  slot: number;                                 // current slot
  ready_queue: ReadyQueue;                      // ϑ — work reports queue
  accumulated: AccumulatedQueue;                // ξ — accumulated work packages
  privileges: Privileges;                       // χ — privileged services
  statistics: ServicesStatistics;                // statistics (for accumulate)

  // Statistics
  vals_curr_stats: PerformanceRecord[];         // current epoch validator stats
  vals_last_stats: PerformanceRecord[];         // previous epoch validator stats

  // Carried between blocks
  _theta_raw?: Uint8Array;                      // θ raw encoding
}

export interface BlockInput {
  header: Header;
  extrinsic: {
    tickets: Ticket[];
    preimages: Preimage[];
    guarantees: Guarantee[];
    assurances: Assurance[];
    disputes: Dispute;
  };
}

export interface BlockStfResult {
  postState: BlockState;
  outputs: {
    safrole: SafroleOutput;
    authorizations: null;
    preimages: PreimagesOutput;
    disputes: DisputesOutput;
    assurances: AssurancesOutput;
    reports: ReportsOutput;
    accumulate: AccumulateOutput;
    statistics: null;
    history: null;
  };
}

export async function applyBlockStf(
  preState: BlockState,
  block: BlockInput,
): Promise<BlockStfResult> {
  const state = structuredClone(preState);
  const { header, extrinsic } = block;

  // 1. Safrole
  const safrolePreState = {
    tau: state.tau,
    eta: state.eta,
    lambda: state.lambda,
    kappa: state.kappa,
    gamma_k: state.gamma_k,
    gamma_a: state.gamma_a,
    gamma_s: state.gamma_s,
    gamma_z: state.gamma_z,
    iota: state.iota,
    post_offenders: state.post_offenders,
  };
  // GP 6.22: η₀' = H(η₀ ⌢ Y(HV)) — extract 32-byte VRF output from 96-byte signature
  const entropyY = ietfVrfOutput(header.entropy_source);
  const safroleInput = {
    slot: header.slot,
    entropy: entropyY,
    extrinsic: extrinsic.tickets,
  };
  const safroleResult = applySafroleStf(safrolePreState, safroleInput);
  Object.assign(state, safroleResult.postState);

  // 2. Authorizations — GP 8.2: guaranteed reports depends on post-accumulate queue
  // so the actual auth pool update is deferred to after Accumulate (7b).
  // Save original auth_pools for Reports' auth hash check (GP 11.29).

  // 3. Preimages
  // Before running Preimages STF, populate lookup_meta from _rawC3 entries
  // so the STF can verify preimage solicitations (GP 9.2).
  // For each preimage in the extrinsic, compute the expected lookup C3 trie key
  // and check if it exists in the service's _rawC3;
  if (extrinsic.preimages.length > 0) {
    for (const p of extrinsic.preimages) {
      const acct = state.accounts.find((a: any) => a.id === p.requester) as any;
      if (!acct) continue;
      if (acct.data.lookup_meta && acct.data.lookup_meta.length > 0) continue;
      const rawC3: [Uint8Array, Uint8Array][] = (acct.data as any)?._rawC3 ?? [];
      // GP D.2: lookup C3 key = H( requester || H(length || H(blob)) )
      const blobHash = hash(p.blob);
      const blobLen = p.blob.length;
      const expectedKey = makeStateKey(u32.enc(p.requester), hash(concatAll(u32.enc(blobLen), blobHash)));
      const expectedKeyHex = toHex(expectedKey);
      const found = rawC3.find(([k]: [Uint8Array, Uint8Array]) => toHex(k) === expectedKeyHex);
      if (found) {
        const [, value] = found; // C3 value corresponding to the preimage key
        const timeslots: number[] = [];
        if (value.length >= 1) {
          const count = value[0];
          for (let i = 0; i < count && (1 + i * 4 + 4) <= value.length; i++) {
            timeslots.push(value[1 + i * 4] | (value[2 + i * 4] << 8) | (value[3 + i * 4] << 16) | (value[4 + i * 4] << 24));
          }
        }
        if (!acct.data.lookup_meta) acct.data.lookup_meta = [];
        acct.data.lookup_meta.push({
          key: { hash: blobHash, length: blobLen },
          value: timeslots.map((ts: number) => new Uint8Array(new Uint32Array([ts]).buffer)),
        });
      }
    }
  }
  // PreimagesState uses AccountsMapEntry[] — structurally compatible at runtime
  const preimagesPreState = {
    accounts: state.accounts as unknown as AccountsMapEntry[],
    statistics: state.statistics,
  };
  const preimagesInput = {
    preimages: extrinsic.preimages,
    slot: header.slot,
  };
  const preimagesResult = applyPreimagesStf(preimagesPreState, preimagesInput);
  state.accounts = preimagesResult.postState.accounts as unknown as ServiceItem[];
  state.statistics = preimagesResult.postState.statistics;

  // 4. Disputes
  const disputesPreState = {
    psi: state.psi,
    rho: state.rho,
    tau: state.tau,
    kappa: state.kappa,
    lambda: state.lambda,
  };
  const disputesInput = {
    disputes: extrinsic.disputes,
  };
  const disputesResult = applyDisputesStf(disputesPreState, disputesInput);
  state.psi = disputesResult.postState.psi;
  state.rho = disputesResult.postState.rho;

  // 5. Assurances — must run before Reports
  const assurancesPreState = {
    avail_assignments: state.avail_assignments ?? state.rho,
    curr_validators: state.curr_validators ?? state.kappa,
  };
  const assurancesInput = {
    assurances: extrinsic.assurances,
    slot: header.slot,
    parent: header.parent,
  };
  const assurancesResult = await applyAssurancesStf(assurancesPreState, assurancesInput);
  state.avail_assignments = assurancesResult.postState.avail_assignments;

  // 4.7: fill in the previous block's state_root BEFORE Reports
  // This must happen early so Reports can verify context.state_root against previous parent_state_root
  {
    const betaHistory = (state.recent_blocks ?? state.beta)?.history;
    if (betaHistory && betaHistory.length > 0) {
      betaHistory[betaHistory.length - 1].state_root = header.parent_state_root;
    }
  }

  // 6. Reports: needs Assurances + Disputes output
  // 13.2: piC and piS are per-block, not cumulative across blocks
  // Reset cores_statistics and services_statistics fresh each block
  const freshCoresStats: CoresActivityRecord[] = Array.from({ length: CORES_COUNT }, () => ({
    da_load: 0, popularity: 0, imports: 0, extrinsic_count: 0,
    extrinsic_size: 0, exports: 0, bundle_size: 0, gas_used: 0n,
  }));
  const reportsPreState = {
    avail_assignments: state.avail_assignments,
    curr_validators: state.curr_validators ?? state.kappa,
    prev_validators: state.prev_validators ?? state.lambda,
    entropy: state.entropy ?? state.eta,
    offenders: state.offenders ?? state.psi?.offenders ?? [],
    recent_blocks: state.recent_blocks ?? state.beta,
    auth_pools: state.auth_pools,
    accounts: state.accounts,
    cores_statistics: freshCoresStats,
    services_statistics: [] as ServicesStatisticsMapEntry[],
  };
  const reportsInput = {
    guarantees: extrinsic.guarantees,
    slot: header.slot,
    known_packages: [], // TODO: derive from state
  };
  const reportsResult = await applyReportsStf(reportsPreState, reportsInput);
  state.avail_assignments = reportsResult.postState.avail_assignments;
  state.rho = state.avail_assignments; // keep rho in sync for blockStateToState
  state.accounts = reportsResult.postState.accounts;
  state.cores_statistics = reportsResult.postState.cores_statistics;
  state.services_statistics = reportsResult.postState.services_statistics;

  // 13.8: popularity p = count of assurances for each core
  for (const a of extrinsic.assurances) {
    const bitfield = a.bitfield;
    for (let byteIdx = 0; byteIdx < bitfield.length; byteIdx++) {
      const byteVal = bitfield[byteIdx];
      for (let bitPos = 0; bitPos < 8; bitPos++) {
        if (((byteVal >> bitPos) & 1) === 1) {
          const coreIdx = byteIdx * 8 + bitPos;
          if (coreIdx < state.cores_statistics.length) {
            state.cores_statistics[coreIdx].popularity += 1;
          }
        }
      }
    }
  }


  // Extract reported segments from Reports STF (for reference only)
  const reportsOk = reportsResult.output && 'ok' in reportsResult.output
    ? reportsResult.output.ok
    : null;

  // Extract available reports from Assurances STF for Accumulate
  // 11.16: reports that achieved 2/3 availability are ready for accumulation
  const assurancesOk = assurancesResult.output && 'ok' in assurancesResult.output
    ? assurancesResult.output.ok
    : null;
  const availableReports: Reports = (assurancesOk?.reported ?? []) as Reports;

  // 14.3: work_packages from Reports STF output (newly accepted guarantees)
  const reportedSegments = (reportsOk?.reported ?? []) as any[];

  // 13.11: R = newly available reports from Assurances, WG = 4104
  for (const r of availableReports) {
    const report = r as any;
    const coreIdx = report.core_index;
    if (coreIdx !== undefined && coreIdx < state.cores_statistics.length) {
      const pkgLength = report.package_spec?.length ?? 0;
      const segCount = report.package_spec?.exports_count ?? 0;
      const daLoad = pkgLength + WG * Math.ceil(segCount * 65 / 64);
      state.cores_statistics[coreIdx].da_load += daLoad;
      if (process.env.JAM_DEBUG_ACC) {
        console.log(`[da_load] core=${coreIdx} pkgLen=${pkgLength} segCount=${segCount} daLoad=${daLoad}`);
      }
    }
  }
  if (process.env.JAM_DEBUG_ACC) {
    console.log(`[applyBlockStf] availableReports count=${availableReports.length}`);
    for (const r of availableReports) {
      console.log(`  report core=${(r as any).core_index} results=${(r as any).results?.length}`);
    }
  }

  // 7. Accumulate
  // AccumulateState.entropy is Entropy (single Uint8Array), not Uint8Array[]
  // AccumulateState.accounts is Accounts (AccountItem[]), structurally compatible at runtime
  const entropyPool = state.entropy ?? state.eta;
  const accumulatePreState = {
    slot: state.slot ?? state.tau,
    entropy: entropyPool[0] as Entropy,
    ready_queue: state.ready_queue,
    accumulated: state.accumulated,
    privileges: state.privileges,
    statistics: state.statistics,
    accounts: state.accounts as unknown as Accounts,
  };
  const accumulateInput = {
    slot: header.slot,
    reports: availableReports,
  };
  const accumulateResult = await applyAccumulateStf(accumulatePreState, accumulateInput);
  state.slot = accumulateResult.postState.slot;
  state.ready_queue = accumulateResult.postState.ready_queue;
  state.accumulated = accumulateResult.postState.accumulated;
  state.privileges = accumulateResult.postState.privileges;
  state.accounts = accumulateResult.postState.accounts as unknown as ServiceItem[];

  // 13.12: Merge services_statistics from all sources:
  //   - Reports: refinement stats (i, x, z, e, r)
  //   - Preimages: provided stats (p)
  //   - Accumulate: accumulate stats (a)
  const accStats = accumulateResult.postState.statistics ?? [];
  const preimageStats = preimagesResult.postState.statistics ?? [];
  const mergedMap = new Map<number, ServicesStatisticsMapEntry>();
  // Start with Reports stats (refinement)
  for (const s of (state.services_statistics ?? [])) {
    mergedMap.set(s.id, structuredClone(s));
  }
  // Merge Preimages provided stats
  for (const s of preimageStats) {
    const existing = mergedMap.get(s.id);
    if (existing) {
      existing.record.provided_count += s.record.provided_count;
      existing.record.provided_size += s.record.provided_size;
    } else {
      mergedMap.set(s.id, structuredClone(s));
    }
  }
  // Merge Accumulate stats
  for (const s of accStats) {
    const existing = mergedMap.get(s.id);
    if (existing) {
      existing.record.accumulate_count += s.record.accumulate_count;
      existing.record.accumulate_gas_used += s.record.accumulate_gas_used;
    } else {
      mergedMap.set(s.id, structuredClone(s));
    }
  }
  state.services_statistics = [...mergedMap.values()].sort((a, b) => a.id - b.id);
  state.statistics = state.services_statistics;

  const accumulateRoot = accumulateResult.output?.ok ?? null;

  // 12.26 - accumulation output log
  // D.2 
  const yieldedByService: Map<number, Uint8Array> = accumulateResult.yieldedByService ?? new Map();
  const sortedTheta: [number, Uint8Array][] = [...yieldedByService.entries()].sort((a, b) => a[0] - b[0]);
  const thetaItemsCount = sortedTheta.length;
  const thetaEncoded = new Uint8Array(1 + thetaItemsCount * 36);
  thetaEncoded[0] = thetaItemsCount;
  for (let i = 0; i < thetaItemsCount; i++) {
    const [sid, h] = sortedTheta[i];
    const off = 1 + i * 36;
    thetaEncoded[off] = sid & 0xff;
    thetaEncoded[off + 1] = (sid >> 8) & 0xff;
    thetaEncoded[off + 2] = (sid >> 16) & 0xff;
    thetaEncoded[off + 3] = (sid >> 24) & 0xff;
    thetaEncoded.set(h, off + 4);
  }
  state._theta_raw = thetaEncoded;

  if (process.env.JAM_DEBUG_ACC) {
    console.log(`[applyBlockStf] accumulateRoot=${accumulateRoot ? toHex(accumulateRoot).slice(0, 40) : 'null'}...`);
  }

  // 7b. Authorizations — GP 8.2-8.3
  // F(c) = authorizer_hash from the guaranteed report on core c
  // rotate auth pools each block
  {
    const authAuths: { core: number; auth_hash: Uint8Array }[] = [];
    for (const g of extrinsic.guarantees) {
      const report = g.report;
      if (report && report.authorizer_hash) {
        authAuths.push({ core: report.core_index, auth_hash: report.authorizer_hash });
      }
    }
    const authPreState = {
      auth_pools: state.auth_pools,
      auth_queues: state.auth_queues,
    };
    const authInput = {
      slot: header.slot % AUTH_QUEUE_SIZE,
      auths: authAuths,
    };
    const authResult = applyAuthorizationsStf(authPreState, authInput);
    state.auth_pools = authResult.postState.auth_pools;
  }

  // 8. Statistics
  const statsPreState = {
    vals_curr_stats: state.vals_curr_stats,
    vals_last_stats: state.vals_last_stats,
    slot: state.tau,
    curr_validators: state.curr_validators ?? state.kappa,
  };
  const statsInput = {
    slot: header.slot,
    author_index: header.author_index,
    extrinsic: extrinsic,
  };
  const statsResult = applyStatsStf(statsPreState, statsInput);
  state.vals_curr_stats = statsResult.postState.vals_curr_stats;
  state.vals_last_stats = statsResult.postState.vals_last_stats;

  // 9. History — runs last, needs accumulate_root from step 7
  // Compute block header hash: H(E(H)) — hash of full sealed header encoding
  // 5.2 - parent hash uses full encoding
  const fullHeaderBytes = HeaderCodec.enc(header);
  const headerHash = hash(fullHeaderBytes);

  const historyPreState = {
    beta: state.beta ?? state.recent_blocks,
  };
  const workPkgs = reportedSegments.map((seg: any) => ({
    hash: seg.work_package_hash,
    exports_root: seg.segment_tree_root,
  }));
  const historyInput = {
    header_hash: headerHash,
    parent_state_root: header.parent_state_root,
    accumulate_root: accumulateRoot ?? new Uint8Array(32),
    work_packages: workPkgs,
  };
  const historyResult = applyHistoryStf(historyPreState, historyInput);
  state.beta = historyResult.postState.beta;

  // Update timeslot
  state.tau = header.slot;

  return {
    postState: state,
    outputs: {
      safrole: safroleResult.output,
      authorizations: null,
      preimages: preimagesResult.output,
      disputes: disputesResult.output,
      assurances: assurancesResult.output,
      reports: reportsResult.output,
      accumulate: accumulateResult.output,
      statistics: statsResult.output,
      history: historyResult.output,
    },
  };
}
