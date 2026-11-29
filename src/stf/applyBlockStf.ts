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
import { AncestorItem } from '../ancestors/types';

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
  // retained ancestor headers A of the block (GP 5.3), when available off-chain
  ancestry?: AncestorItem[],
): Promise<BlockStfResult> {
  const state = structuredClone(preState);
  const { header, extrinsic } = block;

  if (process.env.JAM_DEBUG_OPERAND === "1") {
    (state.rho ?? []).forEach((a: any, c: number) => {
      if (a?.report) {
        const outs = (a.report.results ?? []).map((res: any) => {
          const ok = res.result?.ok;
          const okb = ok instanceof Uint8Array ? Buffer.from(ok.subarray(0,6)).toString('hex') : (typeof ok === 'string' ? ok.slice(0,12) : (ok ? 'ok?' : 'err/none'));
          return `${Buffer.from(res.payload_hash ?? new Uint8Array()).toString('hex').slice(0,8)}:${okb}`;
        });
        console.log(`[preStf:rho] core=${c} hash=${Buffer.from(a.report.package_spec?.hash ?? new Uint8Array()).toString('hex').slice(0,12)} results=${a.report.results?.length} [${outs.join(', ')}]`);
      }
    });
  }

  // Capture the PRIOR timeslot (τ) before Safrole overwrites state.tau with the new slot.
  // The statistics STF (GP 13.4) needs the prior τ to detect epoch rotation of validator stats;
  // using the post-Safrole tau makes e===e' and silently skips the rotation at epoch boundaries.
  const priorTau = state.tau;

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
      // GP D.2: lookup C3 key = H( requester || H(length || H(blob)) )
      const blobHash = hash(p.blob);
      const blobLen = p.blob.length;
      if (!acct.data.lookup_meta) acct.data.lookup_meta = [];
      // Seed PER PREIMAGE: skip only if THIS (hash,length) meta entry is already present
      // (from pre_state or a prior iteration). A blanket "service has any lookup_meta"
      // skip would drop the 2nd+ solicited preimages of the same service, leaving them
      // metaEntry-less → the Preimages STF reverts the whole batch (PREIMAGE_UNNEEDED).
      const alreadySeeded = acct.data.lookup_meta.some(
        (m: any) => toHex(m.key.hash) === toHex(blobHash) && Number(m.key.length) === blobLen
      );
      if (alreadySeeded) continue;
      const rawC3: [Uint8Array, Uint8Array][] = (acct.data as any)?._rawC3 ?? [];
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
    // PRIOR κ (GP 11.13 uses unprimed κ): assurances are signed by the parent block's
    // validator set, so do NOT use the post-Safrole κ′ here (unlike reports/stats below).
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
    // κ′/λ′ (post-Safrole) — GP 11.26-11.27: M is built on κ′ and M* on λ′ when the
    // previous rotation crosses the epoch boundary. state.curr_validators/prev_validators
    // are the stale pre-Safrole copies (same class as the η fix below).
    curr_validators: state.kappa ?? state.curr_validators,
    prev_validators: state.lambda ?? state.prev_validators,
    // Use state.eta (post-Safrole, rotated at epoch boundaries) — NOT state.entropy, which is the
    // stale pre-Safrole value. At an epoch boundary η rotates (η2' = old η1); the validator-core
    // assignment (GP 11.22-11.23) uses η2', so the stale entropy yields a wrong_assignment and the
    // whole guarantee is dropped (empty ρ).
    entropy: state.eta ?? state.entropy,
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
    ancestry,
  };
  const reportsResult = await applyReportsStf(reportsPreState, reportsInput);
  if (process.env.JAM_DEBUG_REPORTS === "1") console.log(`[reports] guarantees=${reportsInput.guarantees?.length ?? 0} output=${JSON.stringify(reportsResult.output)} slot=${header.slot}`);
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
  if (process.env.JAM_DEBUG_ACC || process.env.JAM_DEBUG_OPERAND) {
    console.log(`[applyBlockStf] availableReports count=${availableReports.length}`);
    for (const r of availableReports) {
      const rr = r as any;
      const outs = (rr.results ?? []).map((res: any) => {
        const ok = res.result?.ok;
        const okb = ok instanceof Uint8Array ? Buffer.from(ok.subarray(0,6)).toString('hex') : (typeof ok === 'string' ? ok.slice(0,12) : (ok ? 'ok?' : 'err/none'));
        return `${Buffer.from(res.payload_hash ?? new Uint8Array()).toString('hex').slice(0,8)}:${okb}`;
      });
      console.log(`  report hash=${Buffer.from(rr.package_spec?.hash ?? new Uint8Array()).toString('hex').slice(0,12)} core=${rr.core_index} results=${rr.results?.length} [${outs.join(', ')}]`);
    }
  }

  // 7. Accumulate
  // Use state.eta (updated by Safrole) — NOT state.entropy which may be stale pre-Safrole value
  const entropyPool = state.eta ?? state.entropy;
  if (process.env.JAM_DEBUG_ENTROPY === "1") {
    const hx = (a: any) => a?.[0] ? Buffer.from(a[0]).toString("hex").slice(0, 16) : "none";
    console.log(`[entropy] eta[0]=${hx(state.eta)} entropyPool[0]=${hx((state as any).entropyPool)} entropy[0]=${hx(state.entropy)}`);
  }
  const accumulatePreState = {
    slot: state.slot ?? state.tau,
    entropy: entropyPool[0] as Entropy,
    ready_queue: state.ready_queue,
    accumulated: state.accumulated,
    privileges: state.privileges,
    statistics: state.statistics,
    accounts: state.accounts as unknown as Accounts,
    validatorQueue: state.iota,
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
  // ΩD designate sets ι (validator queue) during accumulate (GP B); apply it back.
  if (accumulateResult.postState.validatorQueue) {
    state.iota = accumulateResult.postState.validatorQueue;
  }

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
  const yieldedPairs: [number, Uint8Array][] = accumulateResult.yieldedPairs ?? [];
  if (process.env.JAM_DEBUG_ACC === "1") {
    console.log(`[applyBlockStf:theta] yieldedPairs size=${yieldedPairs.length}`);
    for (const [sid, h] of yieldedPairs) {
      console.log(`  svc=${sid} hash=${toHex(h).slice(0, 34)}...`);
    }
  }
  // θ pairs arrive canonically sorted (sid asc, hash lex); stable re-sort by sid preserves that.
  const sortedTheta: [number, Uint8Array][] = [...yieldedPairs].sort((a, b) => a[0] - b[0]);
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

  // 7a-bis. Apply accumulate assign results to ϕ (auth_queues) — GP 12.19:
  // ϕ′[c] = ((∆(χA[c])e)q)[c]. Must land BEFORE the authorizations stage (α′ ≺ ϕ′, GP 4.19).
  {
    const aqUpdates: Map<number, Uint8Array> = accumulateResult.authQueueUpdates ?? new Map();
    for (const [core, qBytes] of aqUpdates.entries()) {
      if (core < 0 || core >= state.auth_queues.length) continue;
      const hashes: Uint8Array[] = [];
      for (let i = 0; i + 32 <= qBytes.length; i += 32) hashes.push(qBytes.slice(i, i + 32));
      state.auth_queues[core] = hashes;
      if (process.env.JAM_DEBUG_ACC === "1") {
        console.log(`[applyBlockStf] ϕ[${core}] replaced with ${hashes.length} authorizer hashes (ΩA)`);
      }
    }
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
    slot: priorTau,
    // κ′ (post-Safrole) — GP 13.5 credits guarantee stats via (κ′_v ∈ G), so the
    // rotated set is required at epoch boundaries (stale curr_validators credits
    // the signers' OLD indices).
    curr_validators: state.kappa ?? state.curr_validators,
  };
  const statsInput = {
    slot: header.slot,
    author_index: header.author_index,
    extrinsic: extrinsic,
    // Reporters set G (GP 11.26) — keys resolved against M/M* by the reports STF,
    // so guarantee stats credit κ′ positions even across rotation/epoch boundaries.
    reporters: reportsOk?.reporters ?? [],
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
