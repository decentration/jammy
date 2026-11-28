import fs from "fs";
import path from "path";
import { applyAccumulateStf } from "../../../stf/accumulate/applyAccumulateStf";
import { accumulateSingleService } from "../../../stf/accumulate/accumulateSingleService";
import { runServicePvm } from "../../../stf/accumulate/helpers/runServicePvm";
import { deepConvertHexToBytes } from "../../../codecs";
import { CHAIN_TYPE, JAM_TEST_VECTORS } from "../../../consts";

// ∆1 is replaced by a scripted stand-in so the tests only exercise the ∆+/∆∗ wiring
jest.mock("../../../stf/accumulate/accumulateSingleService");
jest.mock("../../../stf/accumulate/helpers/runServicePvm");

const vectorPath = path.join(JAM_TEST_VECTORS, "stf", "accumulate", CHAIN_TYPE, "process_one_immediate_report-1.json");
const vector = JSON.parse(fs.readFileSync(vectorPath, "utf8"));
const SERVICE = vector.pre_state.accounts[0].id;

const mockedDelta1 = accumulateSingleService as jest.MockedFunction<typeof accumulateSingleService>;
const mockedPvm = runServicePvm as jest.MockedFunction<typeof runServicePvm>;

type Call = { serviceId: number; items: number; transfers: any[] };

// a report with one digest for `serviceId`
const reportFor = (hashByte: number, serviceId: number, gas: number) => {
  const r = JSON.parse(JSON.stringify(vector.input.reports[0]));
  r.package_spec.hash = "0x" + hashByte.toString(16).padStart(2, "0").repeat(32);
  r.results[0].service_id = serviceId;
  r.results[0].accumulate_gas = gas;
  return r;
};

const makeInput = (reports: any[]) => {
  const input = deepConvertHexToBytes({ slot: vector.input.slot, reports });
  for (const r of input.reports) for (const d of r.results) d.accumulate_gas = BigInt(d.accumulate_gas);
  return input;
};

// scripted ∆1: `script(serviceId, call)` returns the ephemeral fields of that invocation
const scriptDelta1 = (script: (sid: number, callIndex: number) => any, calls: Call[]) => {
  mockedDelta1.mockImplementation(async (_state, _slot, serviceId, items, _g, _ctx, _entropy, opts) => {
    calls.push({ serviceId, items: items.length, transfers: opts?.transfers ?? [] });
    return { serviceId, storageWrites: [], newTransfers: [], actualGasUsed: 0n, itemCount: items.length, selfTerminated: false, ...script(serviceId, calls.length - 1) } as any;
  });
};

describe("Accumulate STF - ∆+ round wiring", () => {

  beforeEach(() => {
    mockedDelta1.mockReset();
    mockedPvm.mockReset();
  });

  it("gives a transfer recipient U(f_s,0) + Σt_g + Σd_g without the round budget cap (GP 12.24)", async () => {
    const actual = jest.requireActual("../../../stf/accumulate/accumulateSingleService");
    const preState = deepConvertHexToBytes(vector.pre_state);
    mockedPvm.mockImplementation(() => { throw new Error("no code"); });

    await actual.accumulateSingleService(preState, vector.input.slot, SERVICE, [], 1n, undefined, preState.entropy, {
      transfers: [{ src: 7, dest: SERVICE, amount: 0n, gasLimit: 5000n }],
    });

    expect(mockedPvm).toHaveBeenCalledTimes(1);
    expect(mockedPvm.mock.calls[0][2].gas).toBe(5000n);
  });

  it("orders t′ by sender service id, so i^T of a shared destination follows the senders' ids (GP 12.19)", async () => {
    const calls: Call[] = [];
    // round 1: services 7 and 3 each send one transfer to SERVICE
    scriptDelta1((sid) => sid === 7 || sid === 3
      ? { newTransfers: [{ src: sid, dest: SERVICE, amount: 0n, gasLimit: 0n }] }
      : {}, calls);

    // report order puts service 7 first
    await applyAccumulateStf(deepConvertHexToBytes(vector.pre_state), makeInput([reportFor(0xaa, 7, 10), reportFor(0xbb, 3, 10)]));

    expect(calls.map(c => c.serviceId)).toEqual([3, 7, SERVICE]);
    expect(calls[2].transfers.map((t: any) => t.src)).toEqual([3, 7]);
  });
});
