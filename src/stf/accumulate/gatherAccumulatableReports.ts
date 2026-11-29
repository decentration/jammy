import { toHex, convertToReadableFormat } from "../../utils";
import { Reports, AccumulateState, ReadyRecord } from "./types";

/**
 * gatherAccumulatableReports:
 * - (12.4)-(12.5) partition new items (reports) with no dependencies vs. queued 
 * - (12.7)-(12.12) merges with existing preState.ready_queue to form W* 
 */
export function gatherAccumulatableReports(
    slot: number,
    inputReports: Reports,
    state: AccumulateState
  ): { accumulatable_items: ReadyRecord[], ready_queue_posterior_flattened: ReadyRecord[] } {
    if (process.env.JAM_DEBUG_ACC === "1") console.log("gatherAccumulatableReports reports", inputReports);

    const readyQueue = state.ready_queue;
    let nowAccumulateItems:  ReadyRecord[] = []; // R∗ = R! ⌢ Q(q)
    let readyQueueItems: ReadyRecord[] = []; // RQ, the new entries of ω′_m (12.34)

    const decided = new Set<ReadyRecord>();

    // GP 12.4/12.11: R∗ ≡ R! ⌢ Q(q), where q = ω ⌢ RQ.
    //   R! = new reports (R) with NO prerequisites AND NO segment-root lookups — accumulated
    //        IMMEDIATELY, in core order (R is core-ordered per GP 11.16), and BEFORE the queue.
    //   RQ = new reports WITH deps — these JOIN the existing ready_queue ω and are released by Q
    //        only once their deps are satisfied. A prereq that is already satisfied (by history ξ)
    //        does NOT promote a report into R!: the R!/RQ split is purely on |deps|=0, so such a
    //        report still accumulates AFTER R! (this was the bug — it was pulled ahead of R!).
    const Rbang: ReadyRecord[] = [];
    const queue: ReadyRecord[] = [];
    // ω (existing pending queue) comes first within q, read from bucket m = τ′ mod E:
    // q = E(ω_{m...} ⌢ ω_{...m} ⌢ RQ, P(R!)) (GP 12.10, 12.12)
    const E = readyQueue.length;
    const m = slot % E;
    for (let i = 0; i < E; i++) queue.push(...readyQueue[(m + i) % E]);
    const omegaLength = queue.length;
    // partition new reports R into R! / RQ
    for (const rep of inputReports) {
        const prereqDeps = rep.context.prerequisites ?? [];
        const srDeps =
        (rep.segment_root_lookup ?? []).map(x => x.work_package_hash as Uint8Array);
        const allDeps = prereqDeps.concat(srDeps);
        const item: ReadyRecord = { report: rep, dependencies: allDeps };
        if (allDeps.length === 0) Rbang.push(item); // R!
        else queue.push(item);                       // RQ → appended after ω
    }

    // R! accumulates first (GP 12.11: R∗ = R! ⌢ Q(q))
    for (const item of Rbang) { nowAccumulateItems.push(item); decided.add(item); }

    const accumulatedHashSet = new Set(
      state.accumulated.flat().map(toHex)
    );

    // Q(q): iteratively release queue items whose deps are ALL satisfied — by accumulated
    // history ξ, by R!, or by items accumulated earlier this round. Preserves q (ω⌢RQ) order.
    let progress = true;
    while (progress) {
      progress = false;
      const nowHashSet = new Set(nowAccumulateItems.map(wr => toHex(wr.report.package_spec.hash)));
      for (const item of queue) {
        if (decided.has(item)) continue;
        const deps = item.dependencies ?? [];
        const allDepsSatisfied = deps.every(depHash => {
          const depStr = toHex(depHash as Uint8Array);
          if (accumulatedHashSet.has(depStr)) return true;
          if (nowHashSet.has(depStr)) return true;
          return false;
        });
        if (allDepsSatisfied) {
          nowAccumulateItems.push(item);
          decided.add(item);
          progress = true;
        }
      }
    }
    // GP 12.5/12.34: ϑ′_m = E(RQ, ξ′_{E−1}) with RQ = E(D(r), ξ). Every new queued report goes
    // to ϑ′_m, released into R∗ or not; the caller drops the ones accumulated this block and
    // their dependencies (ξ′_{E−1}) once the rounds are done.
    for (const item of queue.slice(omegaLength)) {
      const filteredDeps = (item.dependencies ?? []).filter(dep => !accumulatedHashSet.has(toHex(dep as Uint8Array)));
      readyQueueItems.push({ ...item, dependencies: filteredDeps });
    }
  
    const readableObject = { 
        nowAccumulateItems: convertToReadableFormat(nowAccumulateItems.map(i => toHex(i.report.package_spec.hash))), 
        readyQueueItems: convertToReadableFormat(readyQueueItems.map(i => toHex(i.report.package_spec.hash)))
    };
    
    // console.log("readableObject nowAccumulateItems and readyQueue", readableObject);

    return { 
        accumulatable_items: nowAccumulateItems, 
        ready_queue_posterior_flattened: readyQueueItems 
    };
  }