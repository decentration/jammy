import { Gas } from "../../types";
import { AccumulateEphemeral, AccumulateState, ReadyRecord, ReportContext } from "./types";
import { accumulateSingleService } from "./accumulateSingleService";

// Aggregated service data from multiple reports
interface ServiceAggregate {
  items: any[];                    // Work item results for this service
  reportContexts: ReportContext[]; // Context from each contributing report (aligned with items)
  reportHashes: Uint8Array[];      // Hashes of reports that contributed items
}

/**
 * accumulateAcceptedReports:
 *  Per GP 12.19/12.24:
 *  - ∆∗ gathers all services from all reports
 *  - ∆1 is called ONCE per service with ALL work items for that service
 *  - Each work item carries its own (p, e, a) from its source report per C.29
 *  - This amortizes PVM setup cost over all work items for each service
 */
export async function accumulateAcceptedReports(
  state: AccumulateState,
  acceptedReports: ReadyRecord[],
  blockGasLimit: Gas,
  slot: number,
  entropy?: Uint8Array,
  transfers: any[] = [],           // deferred transfers delivered this round (GP 12.18)
  freeAccumulation: { id: number; gas: bigint }[] = [], // f: free-gas services of this round (GP 12.18)
): Promise<{
  updatedPostState: AccumulateState;
  accumulatedOutputs: AccumulateEphemeral[];
  newlyAccumulatedHashes: Uint8Array[];
  totalActualGasUsed: bigint;
}> {
  const outputs: AccumulateEphemeral[] = [];
  const done: Uint8Array[] = [];
  let totalActualGasUsed = 0n;

  // 1) Aggregate work items ACROSS all reports by service_id (12.19)
  // gather all service IDs from all work items
  const serviceAggregates = new Map<number, ServiceAggregate>();

  for (const record of acceptedReports) {
    const rep = record.report;
    const repHash = rep.package_spec.hash;

    // Build context for this report (used for per-item encoding per C.29)
    const reportContext: ReportContext = {
      packageSpec: rep.package_spec,
      authorizerHash: rep.authorizer_hash,
      authOutput: rep.auth_output,
      context: rep.context,
    };

    if (process.env.JAM_DEBUG_OPERAND === "1") {
      console.log(`[acceptedRep] hash=${Buffer.from(repHash).toString('hex').slice(0,12)} results=${rep.results.length} payloads=[${rep.results.map((r:any)=>Buffer.from(r.payload_hash ?? new Uint8Array()).toString('hex').slice(0,8)).join(',')}] svcs=[${rep.results.map((r:any)=>r.service_id).join(',')}] gas=[${rep.results.map((r:any)=>r.accumulate_gas).join(',')}]`);
    }
    // Aggregate each result to its service
    for (const res of rep.results) {
      const sid = res.service_id;
      const agg = serviceAggregates.get(sid) ?? {
        items: [],
        reportContexts: [],
        reportHashes: [],
      };
      agg.items.push(res);
      agg.reportContexts.push(reportContext);  // Per-item context!
      agg.reportHashes.push(repHash);
      serviceAggregates.set(sid, agg);
    }

    // Track this report as newly accumulated (12.21/12.23)
    if (!state.accumulated[state.accumulated.length - 1]) {
      state.accumulated.push([]);
    }
    state.accumulated[state.accumulated.length - 1].push(repHash);
    done.push(repHash);
  }

  // GP 12.19: s also holds every transfer destination; ∆1 gets i^T = [t | t_d = s]
  const transfersByDest = new Map<number, any[]>();
  for (const t of transfers) {
    if (!transfersByDest.has(t.dest)) transfersByDest.set(t.dest, []);
    transfersByDest.get(t.dest)!.push(t);
  }
  for (const dest of transfersByDest.keys()) {
    if (!serviceAggregates.has(dest)) serviceAggregates.set(dest, { items: [], reportContexts: [], reportHashes: [] });
  }
  // GP 12.19: s also holds K(f); ∆1 adds U(f_s, 0) to the gas (12.24)
  const freeGas = new Map(freeAccumulation.map(e => [e.id, e.gas] as [number, bigint]));
  for (const id of freeGas.keys()) {
    if (!serviceAggregates.has(id)) serviceAggregates.set(id, { items: [], reportContexts: [], reportHashes: [] });
  }

  // 2) Invoke ∆1 (single-service accumulation) once per service (12.24), iterating the set s
  // in ascending service id (GP 3.7.1), so t′ = [∆(s)_t | s ← s] is in sender-id order (12.19)
  const serviceIds = [...serviceAggregates.keys()].sort((a, b) => a - b);
  for (const serviceId of serviceIds) {
    const agg = serviceAggregates.get(serviceId)!;
    const xfers = transfersByDest.get(serviceId);
    const ep = await accumulateSingleService(
      state,
      slot,
      serviceId,
      agg.items,             // All work items for this service
      blockGasLimit,
      agg.reportContexts,    // Per-item report contexts (aligned with items)
      entropy,               // 32-byte entropy for FETCH sel=1
      { transfers: xfers, freeGas: freeGas.get(serviceId) },
    );

    // no code and no items: u = 0 and N = 0, so not in S (GP 12.29); its posterior e = s
    // still carries the transfer credit (GP B.9)
    if ((ep as any).codeUnavailable && agg.items.length === 0 && !ep.transferCredit) continue;
    outputs.push(ep);
    totalActualGasUsed += (ep.actualGasUsed ?? 0n);
  }

  return {
    updatedPostState: state,
    accumulatedOutputs: outputs,
    newlyAccumulatedHashes: done,
    totalActualGasUsed,
  };
}
