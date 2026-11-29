import fs from "fs";
import path from "path";
import { applyAccumulateStf } from "../../../stf/accumulate/applyAccumulateStf";
import { accumulateSingleService } from "../../../stf/accumulate/accumulateSingleService";
import { runServicePvm } from "../../../stf/accumulate/helpers/runServicePvm";
import { deepConvertHexToBytes } from "../../../codecs";
import { CHAIN_TYPE, JAM_TEST_VECTORS } from "../../../consts";
import { getStagedOnly } from "../../../risc-pvm/interpreter/host/handlers/accumulate/helpers";
import { ExitReasonType } from "../../../risc-pvm/interpreter/types";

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

  it("runs the next round on the posterior χ: a bless in round 1 changes the round 2 assigner (GP 12.19)", async () => {
    const preState = deepConvertHexToBytes(vector.pre_state);
    preState.privileges = { bless: 10, assign: [20, 20], designate: 30, register: 0, always_acc: [] };
    const seenAssign = new Map<number, number[]>();
    const calls: Call[] = [];
    mockedDelta1.mockImplementation((async (state: any, _slot: number, serviceId: number, items: any[], _g: any, _ctx: any, _e: any, opts: any) => {
      seenAssign.set(serviceId, [...state.privileges.assign]);
      calls.push({ serviceId, items: items.length, transfers: opts?.transfers ?? [] });
      const base = { serviceId, storageWrites: [], newTransfers: [], actualGasUsed: 0n, itemCount: items.length, selfTerminated: false };
      // round 1: the manager hands core 0 to 21 and wakes 20 and 21 with transfers;
      // round 2: both try to set the queue of core 0
      if (serviceId === 10) return { ...base,
        blessResult: { manager: 10, assign: [21, 20], designate: 30, register: 0, alwaysAcc: [] },
        newTransfers: [20, 21].map(dest => ({ src: 10, dest, amount: 0n, gasLimit: 0n })),
      } as any;
      return { ...base, assignResult: { queues: new Map([[0, new Uint8Array([serviceId])]]), assigners: new Map() } } as any;
    }) as any);

    const { postState, authQueueUpdates } = await applyAccumulateStf(preState, makeInput([reportFor(0xaa, 10, 10)]));

    expect(calls.map(c => c.serviceId)).toEqual([10, 20, 21]);
    // round 2 starts from χ′ of round 1
    expect(seenAssign.get(21)).toEqual([21, 20]);
    expect(postState.privileges.assign).toEqual([21, 20]);
    // q′_0 = ((∆(a_0)e)_q)_0 with a_0 = 21 the round 2 assigner
    expect(authQueueUpdates.get(0)).toEqual(new Uint8Array([21]));
  });

  it("accumulates χ_Z services with no reports, with their free gas in the first round only (GP 12.18, 12.25)", async () => {
    const preState = deepConvertHexToBytes(vector.pre_state);
    preState.privileges.always_acc = [{ id: SERVICE, gas: 1000n }];
    const freeGas: bigint[] = [];
    mockedDelta1.mockImplementation((async (_state: any, _slot: number, serviceId: number, items: any[], _g: any, _ctx: any, _e: any, opts: any) => {
      freeGas.push(opts?.freeGas ?? 0n);
      // the first invocation sends a transfer to itself, so a second round runs
      const newTransfers = freeGas.length === 1 ? [{ src: serviceId, dest: serviceId, amount: 0n, gasLimit: 5n }] : [];
      return { serviceId, storageWrites: [], newTransfers, actualGasUsed: 1n, itemCount: items.length, selfTerminated: false } as any;
    }) as any);

    const { postState } = await applyAccumulateStf(preState, makeInput([]));

    expect(freeGas).toEqual([1000n, 0n]);
    const stats = postState.statistics.find((s: any) => s.id === SERVICE);
    expect(stats?.record.accumulate_count).toBe(0);
    expect(stats?.record.accumulate_gas_used).toBe(2n);
  });

  describe("deferred-transfer credit is local to the recipient's invocation (GP B.9)", () => {
    const RECIPIENT = 2000;
    const OTHER = 3000;
    // round 1: SERVICE sends 100 to RECIPIENT and 0 to OTHER, so both run in round 2
    const setup = () => {
      const preState = deepConvertHexToBytes(vector.pre_state);
      for (const id of [RECIPIENT, OTHER]) preState.accounts.push({ ...structuredClone(preState.accounts[0]), id });
      const actual = jest.requireActual("../../../stf/accumulate/accumulateSingleService");
      mockedDelta1.mockImplementation(actual.accumulateSingleService);
      const before = BigInt(preState.accounts.find((a: any) => a.id === RECIPIENT).data.service.balance);
      return { preState, before };
    };
    const sendRound1 = (sid: number, opts: any) => {
      if (sid !== SERVICE) return false;
      opts.env.acc.allocator.transfers = [RECIPIENT, OTHER].map(to => ({
        from: BigInt(SERVICE), to: BigInt(to), amount: to === RECIPIENT ? 100n : 0n, gasLimit: 10n, memo: new Uint8Array(128),
      }));
      return true;
    };
    const halt = (opts: any) => ({ exit: { type: ExitReasonType.Halt }, gas: opts.gas, registers: new Array(13).fill(0n) }) as any;

    it("another service sees the pre-credit balance, the recipient sees and keeps the credit", async () => {
      const { preState, before } = setup();
      const seen = new Map<number, bigint>();
      mockedPvm.mockImplementation(((_state: any, sid: number, opts: any) => {
        if (!sendRound1(sid, opts)) seen.set(sid, getStagedOnly(opts.env, BigInt(RECIPIENT))!.balance);
        return halt(opts);
      }) as any);

      const { postState } = await applyAccumulateStf(preState, makeInput([reportFor(0xaa, SERVICE, 10)]));

      expect(seen.get(OTHER)).toBe(before);           // `info` on the recipient, same round
      expect(seen.get(RECIPIENT)).toBe(before + 100n); // the recipient's own context
      expect(BigInt(postState.accounts.find((a: any) => a.id === RECIPIENT)!.data.service.balance)).toBe(before + 100n);
    });

    it("a recipient without code still receives the credit (c = ∅ yields e = s)", async () => {
      const { preState, before } = setup();
      mockedPvm.mockImplementation(((_state: any, sid: number, opts: any) => {
        if (sendRound1(sid, opts)) return halt(opts);
        if (sid === RECIPIENT) throw new Error("no code");
        return halt(opts);
      }) as any);

      const { postState } = await applyAccumulateStf(preState, makeInput([reportFor(0xaa, SERVICE, 10)]));

      expect(BigInt(postState.accounts.find((a: any) => a.id === RECIPIENT)!.data.service.balance)).toBe(before + 100n);
    });
  });
});
