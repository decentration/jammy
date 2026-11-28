
import { compareBytes, toHex } from "../../utils";
import { AccumulateState, AccumulateInput, AccumulateOutput, Reports, AccumulatedQueueItem, AccumulatedQueue, SingleReportItem, ReadyRecord, ReadyQueueItem, ReadyQueue, WorkPackageHash, ServicesStatistics, AccumulateEphemeral, } from "./types";
import { EPOCH_LENGTH, VALIDATOR_COUNT } from "../../consts";
import { ValidatorsInfoCodec } from "../../codecs";
import { computeBlockGasLimit, applyDeferredTransfers, integratePreimages, gasBookeeping, editQueue, rotateAccumulated, updateReadyQueue } from "./helpers";
import { accumulateAcceptedReports } from "./accumulateAcceptedReports";
import { accumulateSingleService } from "./accumulateSingleService";
import { chunkAccumulatableReportsByGas } from "./chunkAccumulatableReportByGas";
import { gatherAccumulatableReports } from "./gatherAccumulatableReports";
import { Gas, ServicesStatisticsMapEntry } from "../../types";
import { coerceU64 } from "../../codecs";
import { applyIntermediateChanges } from "./applyIntermediateChanges";
import { computeAccumulateOk } from "./utils/computeAccumulateOk";


const DEBUG_ACC = process.env.JAM_DEBUG_ACC === "1";

/** applyAccumulateStf:
 *  - General idea for the main entry point for the Accumulate STF.
 *  - It takes the pre_state and input, and returns the post_state and output.
 *  - 1) Clone preState, and get data from input and preState
 *  - 2) Gather "accumulatable items" (the final set W*) from input.reports & preState.ready_queue 
 *       (12.4)- 12.12)
 *  - 3) Computesblock gas-limit g (12.20)
 *  - 4) Perform accumulation for each service using pvm-ffi. 
 *       Accumulates all relevant services by running their pvm logic
 *      (12.16 - 12.17). Single-service logic (12.19), concurrently.
 *  - 6) Apply intermediate changes
 *  - 7) TODO: Handle deferred async transfers (12.26 - 12.30)
 *  - 8) TODO: Integrate new preimages (12.34 - 12.39)
 *  - 9) Update state, done!
 * @param preState 
 * @param input 
 * @returns 
 */
export async function applyAccumulateStf(
  preState: AccumulateState,
  input: AccumulateInput,
): Promise<{ output: AccumulateOutput; postState: AccumulateState; yieldedPairs: [number, Uint8Array][]; authQueueUpdates: Map<number, Uint8Array> }> {

  // 1) clone preState, deconstruct input, and rotate accumulated
  const { slot, reports } = input;
  const postState: AccumulateState = structuredClone(preState);

  // 2)
  // When we find an accumulable we add such items to the accumulatableReports list. 
  // split incoming reports into: immediately accumulatable (W!) and postponed (WQ => ready_queue)
  // RQ is edited with the prior ξ (12.5), so rotate only after gathering.
  const { accumulatable_items: accumulatableReports, ready_queue_posterior_flattened: waiting
  } = gatherAccumulatableReports(slot, reports, postState);

  rotateAccumulated(postState, preState.slot, slot); // 12.32

  if (DEBUG_ACC) {
    console.log("[acc] accumulatable:", accumulatableReports.length, "waiting:", waiting.length);
  }

  // 3) update ready_queue: put the non-ready input reports into ready queue
  updateReadyQueue(postState, slot, preState.slot, waiting);

  // 4) calculate block gas-limit (12.20)
  let blockGasLimit: Gas = computeBlockGasLimit(postState);

  const accumulatedHashes = new Set<string>();
  const nowAccumulatable: ReadyRecord[] = accumulatableReports;
  const possiblyAccumulatable: ReadyRecord[] = [];


  // we need to update accumulatable with reports that has available dependencies
  let accumulatable: ReadyRecord[] = nowAccumulatable.concat(possiblyAccumulatable)
  let allOutputs: AccumulateEphemeral[] = [];

  const perService = new Map<number, { count: number; gas: Gas }>();

  const processed: ReadyRecord[] = [];

  // 5) loop over the accumulatable reports
  while (accumulatable.length) {

    // 5a)  pick a gas-bounded prefix (12.16)
    const { acceptedReports, leftoverReports } = chunkAccumulatableReportsByGas(accumulatable, blockGasLimit);
    processed.push(...acceptedReports);

    if (DEBUG_ACC) {
      console.log("[acc] accepted:", acceptedReports.length,
        "leftover:", leftoverReports.length,
        "blockGas:", String(blockGasLimit));
    }

    // nothing fits => break
    if (acceptedReports.length === 0) break;




    // 5b) accumulate them 12.17
    const { accumulatedOutputs: batchResults, newlyAccumulatedHashes, totalActualGasUsed } = await accumulateAcceptedReports(
      postState,
      acceptedReports,
      blockGasLimit,
      slot,
      postState.entropy
    );

    // Per-service stats from actual gas
    // GP A.44
    // Plus protocol overhead from 12.24
    for (const br of batchResults) {
      const sid = br.serviceId;
      const cur = perService.get(sid) ?? { count: 0, gas: 0n };
      const itemCount = br.itemCount ?? 1;
      cur.count += itemCount;

      // Raw PVM gas: u = initial_gas - remaining_gas
      const rawGas = br.actualGasUsed ?? 0n;

      // B.9: if code was unavailable (c is null), total gas = 0
      if (br.codeUnavailable) {
        cur.gas += 0n;  // B.9: u = 0 when c = ∅
        perService.set(sid, cur);
        continue;
      }


      const totalGas = rawGas;

      if (process.env.JAM_DEBUG_ACC === '1') {
        const writeSizes = br.storageWrites?.map(sw => `${Buffer.from(sw.key).toString('hex')}:${sw.value.length}`) ?? [];
        console.log(`[acc:gas] svc=${sid} items=${itemCount} rawPvmGas=${rawGas} totalGas=${totalGas} cumGas=${cur.gas + totalGas} writes=[${writeSizes.join(',')}]`);
      }

      cur.gas += totalGas;
      perService.set(sid, cur);
    }

    allOutputs.push(...batchResults);

    // const g = (x: any) => (x !== undefined && x !== null) ? (coerceU64(x) ?? 0n) : 0n;

    // for (const rec of processed) {
    //   for (const item of rec.report.results) {
    //     const sid = item.service_id;
    //     const cur = perService.get(sid) ?? { count: 0, gas: 0n };
    //     cur.count += 1;
    //     cur.gas += g(item.accumulate_gas);  // sum advertised per-item gas
    //     perService.set(sid, cur);
    //   }
    // }



    // if (DEBUG_ACC) {
    //   const writes = batchResults.flatMap(r => r.ephemeralForThisReport ?? [])
    //                              .flatMap(e => e.ephemeral?.storageWrites ?? []);
    //   console.log("[acc] batch outputs:", batchResults.length, 
    //               "storageWrites:", writes.length);
    // }


    // 5c) gas bookkeeping: reduce the gas limit by the sum of all gas used in the accepted reports
    blockGasLimit = blockGasLimit - totalActualGasUsed;
    // 5c.2) check if we are out of gas
    if (blockGasLimit <= 0n) break;

    // 5d) remove the hashes from the ready queue
    // and remove deps now satisfied
    newlyAccumulatedHashes.forEach(h => {
      const hash = toHex(h);
      if (!accumulatedHashes.has(hash)) {
        accumulatedHashes.add(hash);
        // push into current bucket of accumulated if not present yet
        const bucket = postState.accumulated[postState.accumulated.length - 1];
        if (!bucket.some(b => toHex(b) === hash)) {
          bucket.push(h);
        }

        // lexicographic sort 
        bucket.sort((a, b) => compareBytes(a, b));
      }
    });

    // we remove the hashes we just finished from the ready queue
    // and remove any dependencies that are now satisfied
    postState.ready_queue = postState.ready_queue.map(b => editQueue(b, accumulatedHashes));

    // 5e) put leftover part of this batch back to its bucket
    if (leftoverReports.length) {
      const bucket = slot % EPOCH_LENGTH;
      postState.ready_queue[bucket].push(...leftoverReports);
    }

    // 5f) find the next wave of now unblocked reports (12.8)
    accumulatable = postState.ready_queue.flatMap(
      b => b.filter(r => r.dependencies.length === 0)
    );
  }

  // updated slot
  postState.slot = slot;


  // 6) apply intermediate changes
  applyIntermediateChanges(postState, allOutputs, slot);

  // 6a) Deferred-transfer delivery ROUNDS (Ψ_T, GP 12.18/12.26-12.30 + B.4):
  //  - recipients are CREDITED before their invocation (GP B.4: the invocation runs against
  //    a balance that already includes Σ received; a code-less recipient keeps the credit);
  //  - transfers emitted DURING an on_transfer round feed a FURTHER round (GP 12.18's ∆+
  //    recursion continues while transfers remain — multi-hop A→B→C must run C).
  // on_transfer (Ψ_T) reuses the service's accumulate entry; the service distinguishes the
  // two by the input (work items vs transfers fetched via FETCH selectors 16/17).
  const onTransferOutputs: AccumulateEphemeral[] = [];
  let pendingTransfers: any[] = allOutputs.flatMap(ep => ((ep as any).newTransfers ?? []));
  let transferRound = 0;
  while (pendingTransfers.length > 0 && transferRound < 32) {
    transferRound++;
    const transfersByDest = new Map<number, any[]>();
    for (const t of pendingTransfers) {
      if (!transfersByDest.has(t.dest)) transfersByDest.set(t.dest, []);
      transfersByDest.get(t.dest)!.push(t);
    }
    // Credit every recipient of this round BEFORE any Ψ_T invocation (GP B.4).
    applyDeferredTransfers(postState, [{ newTransfers: pendingTransfers }]);
    pendingTransfers = [];
    const roundOutputs: AccumulateEphemeral[] = [];
    const onTransferGas = new Map<number, bigint>();
    for (const [destId, xfers] of transfersByDest.entries()) {
      const dest = postState.accounts.find(a => a.id === destId);
      if (!dest) continue;
      try {
        const ep = await accumulateSingleService(
          postState, slot, destId, [], blockGasLimit, undefined, postState.entropy,
          { transfers: xfers },
        );
        if ((ep as any).codeUnavailable) continue; // no code → no on_transfer (credit kept)
        roundOutputs.push(ep);
        onTransferGas.set(destId, ep.actualGasUsed ?? 0n);
        if (DEBUG_ACC) console.log(`[onTransfer] round=${transferRound} svc=${destId} transfers=${xfers.length} gasUsed=${ep.actualGasUsed} writes=${ep.storageWrites?.length ?? 0}`);
      } catch (e: any) {
        if (DEBUG_ACC) console.log(`[onTransfer] round=${transferRound} svc=${destId} failed: ${e?.message ?? e}`);
      }
    }
    if (roundOutputs.length > 0) {
      applyIntermediateChanges(postState, roundOutputs, slot);
      // Fold on-transfer gas into the per-service tally (added to accumulate_gas_used).
      for (const [sid, g] of onTransferGas.entries()) {
        const cur = perService.get(sid) ?? { count: 0, gas: 0n };
        cur.gas += g;
        perService.set(sid, cur);
      }
      onTransferOutputs.push(...roundOutputs);
      // Transfers created during THIS round deliver in the next round.
      pendingTransfers = roundOutputs.flatMap(ep => ((ep as any).newTransfers ?? []));
    }
  }
  if (transferRound >= 32 && pendingTransfers.length > 0 && DEBUG_ACC) {
    console.log(`[onTransfer] WARNING: round cap hit with ${pendingTransfers.length} undelivered transfers`);
  }


  // All ∆1 invocations — the work rounds AND the Ψ_T transfer rounds — contribute their
  // staged privilege/preimage results equally (GP 12.18: every round is a full ∆1).
  const allInvocations = [...allOutputs, ...onTransferOutputs];
  // Round-initial χ snapshot: GP 12.19's R-function gates each privilege field on the
  // ROUND-INITIAL owner (v′ = R(v, …) with v = pre-bless χV), so the gates below must not
  // observe this block's own bless application.
  const chiSnapshot = structuredClone(postState.privileges);

  // 6b) Apply bless result to χ (privileges) — GP 12.27/12.19
  // ONLY the manager privilege (χ_m) may bless the full tuple; the R-function additionally
  // lets the OWNER of χ_v / χ_r hand off their OWN field when the manager didn't change it
  // (GP 12.20: "privileges are owned").
  const managerId = chiSnapshot?.bless;
  const chiAssign: number[] = chiSnapshot?.assign ?? [];
  // An invocation's posterior (xe)a[c]: ΩB replaces the whole vector (clearing earlier ΩA
  // hand-offs), a later ΩA on core c replaces entry c; otherwise the round-initial χA[c].
  const contextAssign = (ep: any, c: number): number => {
    const handoff = ep.assignResult?.assigners?.get(c);
    if (handoff !== undefined) return Number(handoff);
    return ep.blessResult ? ep.blessResult.assign[c] : chiAssign[c];
  };
  for (const ep of allInvocations) {
    if (ep.serviceId !== managerId) continue;
    const xe = ep as any;
    const br = xe.blessResult;
    if (br) {
      postState.privileges = {
        bless: br.manager,
        assign: br.assign.map((_: number, c: number) => contextAssign(xe, c)),
        designate: br.designate,
        register: br.register,
        always_acc: (br.alwaysAcc ?? []).map((e: any) => ({ id: e.id, gas: e.gas })),
      };
      if (DEBUG_ACC) console.log(`[acc:bless] Applied: m=${br.manager} v=${br.designate} r=${br.register} assign=[${br.assign}] always_acc=${br.alwaysAcc?.length ?? 0}`);
      break; // Only one bless per block
    }
  }
  // R-function self-handoff for χ_v / χ_r: owner's own bless applies iff the manager left
  // the field unchanged (GP 12.20 R(o,a,b) = b if a = o else a).
  for (const ep of allInvocations) {
    const br = (ep as any).blessResult;
    if (!br || ep.serviceId === managerId) continue;
    if (ep.serviceId === chiSnapshot?.designate
        && postState.privileges.designate === chiSnapshot.designate) {
      postState.privileges.designate = br.designate;
      if (DEBUG_ACC) console.log(`[acc:bless-handoff] χ_v owner ${ep.serviceId} → ${br.designate}`);
    }
    if (ep.serviceId === chiSnapshot?.register
        && postState.privileges.register === chiSnapshot.register) {
      postState.privileges.register = br.register;
      if (DEBUG_ACC) console.log(`[acc:bless-handoff] χ_r owner ${ep.serviceId} → ${br.register}`);
    }
  }

  // 6c) Apply designate result to ι (validator queue) — GP B (ΩD), 12.19 i′ = (∆(v)e)i.
  // The handler already gates on χ_v (HUH otherwise); gate here on the ROUND-INITIAL χ_v.
  const designatorId = chiSnapshot?.designate;
  for (const ep of allInvocations) {
    if (ep.serviceId !== designatorId) continue;
    const dr = (ep as any).designateResult as Uint8Array | undefined;
    if (dr && dr.length >= VALIDATOR_COUNT * 336) {
      postState.validatorQueue = ValidatorsInfoCodec.dec(dr);
      if (DEBUG_ACC) console.log(`[acc:designate] svc=${ep.serviceId} applied ${postState.validatorQueue.length} validator keys to ι`);
      break; // Only the designator's designate is committed
    }
  }

  // 6d) Apply assign results — GP 12.19: q′c = ((∆(ac)e)q)c and
  // a′c = R(ac, (e∗a)c, ((∆(ac)e)a)c): both are taken ONLY from the context of the
  // round-initial assigner ac of core c (another service may ΩB-bless itself a[c] and
  // then ΩA, but that context never reaches ϕ′[c] or χ′A[c]).
  const authQueueUpdates = new Map<number, Uint8Array>();
  for (const ep of allInvocations) {
    const ar = (ep as any).assignResult as
      | { queues: Map<number, Uint8Array>; assigners: Map<number, bigint> }
      | undefined;
    for (let core = 0; core < chiAssign.length; core++) {
      if (ep.serviceId !== chiAssign[core]) continue;
      const qBytes = ar?.queues.get(core);
      if (qBytes) authQueueUpdates.set(core, qBytes);
      // Manager's bless wins per core (R-function); otherwise the owner's hand-off applies.
      const own = contextAssign(ep, core);
      if (own !== chiAssign[core] && postState.privileges.assign[core] === chiAssign[core]) {
        postState.privileges.assign[core] = own;
        if (DEBUG_ACC) console.log(`[acc:assign] χ_A[${core}] → ${own}`);
      }
    }
  }

  // 7) Deferred-transfer credits are applied per delivery round in 6a (GP B.4) — no
  // second credit pass here.

  // 8) integrate new preimages (ΩP provisions from EVERY ∆1 invocation)
  // GP 12.4: only integrate provides whose target was solicited in the PRIOR state — pass the
  // set of service IDs that existed before this block so created-this-block targets are deferred.
  const priorServiceIds = new Set<number>(preState.accounts.map(a => a.id));
  integratePreimages(postState, allInvocations, priorServiceIds);

  // π provided_count / provided_size (GP 13.12): the provided statistic is
  // p ▸ ∑(s,d)∈E_P (1, |d|) — i.e. it counts ONLY the block preimages extrinsic E_P
  // (per-target service). The accumulate-stage ΩP provisions ⋃∆(s)_p are integrated into
  // state (integratePreimages, above, via GP ∆* I(…, ⋃∆(s)_p)) but are NOT part of the
  // provided statistic. E_P-derived provided stats are produced by the preimages STF
  // (applyPreimagesStf) and merged into these records in applyBlockStf. So we emit 0 here.

  // Services

  postState.statistics = Array.from(perService.entries())
    // GP 12.29: the accumulation-statistics map S ≡ { s ↦ (G(s), N(s)) ∣ G(s) + N(s) ≠ 0 }
    // — i.e. K(S) holds only services that actually accumulated (gas used G(s) or work-items
    // N(s) ≠ 0). An on_transfer-only recipient whose Ψ_T used no gas leaks in here as
    // {count:0, gas:0n} (the gas-fold below seeds the map entry); GP excludes it — drop it
    // so we don't emit an EXTRA service-stats entry.
    .filter(([, { count, gas }]) => count > 0 || gas > 0n)
    .map<ServicesStatisticsMapEntry>(([id, { count, gas }]) => ({
      id,
      record: {
        provided_count: 0,  // GP 13.12: only E_P contributes (merged from preimages STF)
        provided_size: 0,
        refinement_count: 0,
        refinement_gas_used: 0n,
        imports: 0,
        extrinsic_count: 0,
        extrinsic_size: 0,
        exports: 0,
        accumulate_count: count,
        accumulate_gas_used: gas,
      },
    }))
    .sort((a, b) => a.id - b.id);

  // GP 12.31: a_a = τ′ if s ∈ K(S), where S keeps entries with G(s)+N(s) ≠ 0 (12.29) —
  // an on_transfer-only recipient that burned gas but processed 0 items still gets bumped.
  for (const [sid, { count, gas }] of perService.entries()) {
    if (count > 0 || gas > 0n) {
      const acc = postState.accounts.find(a => a.id === sid);
      if (acc) acc.data.service.last_accumulation_slot = slot;
    }
  }


  // 9) Update state
  // Collect the accumulation-output pairings b (GP 12.17 B, 12.26 θ′ ≡ [(s,h) ∈ b]) from every ∆1
  // invocation's 32-byte Halt return value (GP collapse-C). b is a SET of (s,h) PAIRS — a service
  // accumulated in BOTH the work pass AND the on_transfer (ΨT) pass contributes one pair per
  // invocation (deduping only exact (s,h) duplicates), not a per-service latest-wins value.
  const yieldedPairs: [number, Uint8Array][] = [];
  const seenPairs = new Set<string>();
  for (const ep of [...allOutputs, ...onTransferOutputs]) {
    if (ep.accumulationOutput && ep.accumulationOutput.length === 32) {
      const pairKey = `${ep.serviceId}:${toHex(ep.accumulationOutput)}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        yieldedPairs.push([ep.serviceId, ep.accumulationOutput]);
      }
    }
  }
  // Canonical set order: service id asc, then hash bytes lexicographic (same-service pairs).
  yieldedPairs.sort((a, b) => (a[0] - b[0]) || compareBytes(a[1], b[1]));
  const okHash = computeAccumulateOk(yieldedPairs);
  const finalOutput: AccumulateOutput = { ok: okHash };
  return { output: finalOutput, postState, yieldedPairs, authQueueUpdates };
}

