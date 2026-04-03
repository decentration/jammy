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
  const safroleInput = {
    slot: header.slot,
    entropy: header.entropy_source,
    extrinsic: extrinsic.tickets,
  };
  const safroleResult = applySafroleStf(safrolePreState, safroleInput);
  Object.assign(state, safroleResult.postState);

  // 2. Authorizations
  const authPreState = {
    auth_pools: state.auth_pools,
    auth_queues: state.auth_queues,
  };
  const authInput = {
    slot: header.slot,
    auths: [], // TODO: extract from block/state
  };
  const authResult = applyAuthorizationsStf(authPreState, authInput);
  state.auth_pools = authResult.postState.auth_pools;
  state.auth_queues = authResult.postState.auth_queues;

  // 3. Preimages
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

  // 6. Reports — needs Assurances + Disputes output
  const reportsPreState = {
    avail_assignments: state.avail_assignments,
    curr_validators: state.curr_validators ?? state.kappa,
    prev_validators: state.prev_validators ?? state.lambda,
    entropy: state.entropy ?? state.eta,
    offenders: state.offenders ?? state.psi?.offenders ?? [],
    recent_blocks: state.recent_blocks ?? state.beta,
    auth_pools: state.auth_pools,
    accounts: state.accounts,
    cores_statistics: state.cores_statistics ?? [],
    services_statistics: state.services_statistics ?? [],
  };
  const reportsInput = {
    guarantees: extrinsic.guarantees,
    slot: header.slot,
    known_packages: [], // TODO: derive from state
  };
  const reportsResult = await applyReportsStf(reportsPreState, reportsInput);
  state.avail_assignments = reportsResult.postState.avail_assignments;
  state.accounts = reportsResult.postState.accounts;
  state.cores_statistics = reportsResult.postState.cores_statistics;
  state.services_statistics = reportsResult.postState.services_statistics;

  // Extract reported items for Accumulate
  // TODO: The Reports STF outputs SegmentItem[], but Accumulate expects Report[].
  // The actual Report objects come from the guarantees pipeline — this mapping
  // will be refined when the full block processing is wired up.
  const reportsOk = reportsResult.output && 'ok' in reportsResult.output
    ? reportsResult.output.ok
    : null;
  const reportedItems = (reportsOk?.reported ?? []) as unknown as Reports;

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
    reports: reportedItems,
  };
  const accumulateResult = await applyAccumulateStf(accumulatePreState, accumulateInput);
  state.slot = accumulateResult.postState.slot;
  state.ready_queue = accumulateResult.postState.ready_queue;
  state.accumulated = accumulateResult.postState.accumulated;
  state.privileges = accumulateResult.postState.privileges;
  state.statistics = accumulateResult.postState.statistics;
  state.accounts = accumulateResult.postState.accounts as unknown as ServiceItem[];

  const accumulateRoot = accumulateResult.output?.ok ?? null;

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
  const historyPreState = {
    beta: state.beta ?? state.recent_blocks,
  };
  const historyInput = {
    header_hash: header.parent,
    parent_state_root: header.parent_state_root,
    accumulate_root: accumulateRoot ?? new Uint8Array(32),
    work_packages: [] as WorkPackage[], // TODO: extract from reports output
  };
  const historyResult = applyHistoryStf(historyPreState, historyInput);
  state.beta = historyResult.postState.beta;

  // Update timeslot
  state.tau = header.slot;

  return {
    postState: state,
    outputs: {
      safrole: safroleResult.output,
      authorizations: authResult.output,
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
