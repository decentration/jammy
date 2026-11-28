import fs from "fs";
import path from "path";
import { applyAccumulateStf } from "../../../stf/accumulate/applyAccumulateStf";
import { chunkAccumulatableReportsByGas } from "../../../stf/accumulate/chunkAccumulatableReportByGas";
import { computeBlockGasLimit } from "../../../stf/accumulate/helpers";
import { deepConvertHexToBytes } from "../../../codecs";
import { toHex } from "../../../utils";
import { CHAIN_TYPE, EPOCH_LENGTH, JAM_TEST_VECTORS } from "../../../consts";

const vectorPath = path.join(JAM_TEST_VECTORS, "stf", "accumulate", CHAIN_TYPE, "process_one_immediate_report-1.json");

const record = (hash: number, gas: bigint) => ({
  report: {
    package_spec: { hash: new Uint8Array(32).fill(hash) },
    results: [{ service_id: 1, accumulate_gas: gas }],
  },
  dependencies: [],
}) as any;

describe("Accumulate STF - accumulation rounds", () => {

  it("takes the longest gas-bounded prefix of R∗ (GP 12.18)", () => {
    const reports = [record(1, 5n), record(2, 10n), record(3, 1n)];
    const { acceptedReports, leftoverReports } = chunkAccumulatableReportsByGas(reports, 10n);
    // the third report would fit after the first, but it is not part of the prefix
    expect(acceptedReports).toEqual([reports[0]]);
    expect(leftoverReports).toEqual([reports[1], reports[2]]);
  });

  it("keeps a released queued report that ran out of gas in ϑ′_m with edited dependencies (GP 12.34)", async () => {
    const vector = JSON.parse(fs.readFileSync(vectorPath, "utf8"));
    const preState = deepConvertHexToBytes(vector.pre_state);
    const g = computeBlockGasLimit(preState);

    // R!: the vector's report, advertising the whole block budget g
    const immediate = JSON.parse(JSON.stringify(vector.input.reports[0]));
    immediate.results[0].accumulate_gas = g.toString();
    // RQ: a report whose prerequisite is already in ξ, so Q releases it into R∗ after R!
    const queued = JSON.parse(JSON.stringify(vector.input.reports[0]));
    queued.package_spec.hash = "0x" + "22".repeat(32);
    queued.context.prerequisites = ["0x" + "33".repeat(32)];
    queued.results[0].accumulate_gas = g.toString();
    preState.accumulated[EPOCH_LENGTH - 1] = [deepConvertHexToBytes("0x" + "33".repeat(32))];

    const input = deepConvertHexToBytes({ slot: vector.input.slot, reports: [immediate, queued] });
    for (const r of input.reports) for (const d of r.results) d.accumulate_gas = BigInt(d.accumulate_gas);

    const { postState } = await applyAccumulateStf(preState, input);

    // only R! is accumulated: ξ′_{E−1} = P(R∗_{...n})
    const accumulated = postState.accumulated[EPOCH_LENGTH - 1].map((h: Uint8Array) => toHex(h));
    expect(accumulated).toEqual([toHex(input.reports[0].package_spec.hash)]);

    // ϑ′_m = E(RQ, ξ′_{E−1}) with RQ = E(D(r), ξ): the queued report stays, its dependency removed
    const m = input.slot % EPOCH_LENGTH;
    const bucket = postState.ready_queue[m];
    expect(bucket.map((r: any) => toHex(r.report.package_spec.hash))).toEqual(["0x" + "22".repeat(32)]);
    expect(bucket[0].dependencies).toEqual([]);
    expect(postState.ready_queue.flat().length).toBe(1);
  }, 300000);
});
