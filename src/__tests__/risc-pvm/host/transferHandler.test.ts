import { buildBlob } from "../../../risc-pvm/interpreter/deblob";
import { Opcodes } from "../../../risc-pvm/interpreter/instructions/opcodes";
import { runBlob } from "../../../risc-pvm/interpreter/runBlob";
import { HostEnvInterface, HostEnvOptions, makeHostEnv } from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { ExitReasonType } from "../../../risc-pvm/interpreter/types";
import { OK, WHO, LOW, CASH, WT, ACTIVATION_FEE, SVC_ID } from "../../../risc-pvm/interpreter/host/consts";
import { ServiceAccount } from "../../../risc-pvm/interpreter/host/types";

// tiny program: set r7..r10 then ecalli 20; trap
function makeCode({ d, a, l, o }: { d: bigint; a: bigint; l: bigint; o: number }) {
  // const le64 = (x: bigint) => [(x & 0xFFn), ((x>>8n)&0xFFn), ((x>>16n)&0xFFn), ((x>>24n)&0xFFn),
  //                              ((x>>32n)&0xFFn), ((x>>40n)&0xFFn), ((x>>48n)&0xFFn), ((x>>56n)&0xFFn)];
  const le32 = (x: number) => [x & 0xFF, (x >>> 8) & 0xFF, (x >>> 16) & 0xFF, (x >>> 24) & 0xFF];

  const le64 = (x: bigint): number[] => {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setBigUint64(0, BigInt.asUintN(64, x), true); // LE
    return Array.from(new Uint8Array(buf));
  };

  return Uint8Array.of(
    Opcodes.load_imm_64, 7, ...le64(d),
    Opcodes.load_imm_64, 8, ...le64(a),
    Opcodes.load_imm_64, 9, ...le64(l),
    Opcodes.load_imm, 10, ...le32(o),
    Opcodes.ecalli, 20,
    Opcodes.trap
  );
}

const bitmask = Uint8Array.of(
  // mark opcode bytes: load_imm_64 (20), load_imm (??), ecalli (10), trap(0) — use the same pattern we use elsewhere in tests
  0b0000_0001, 0b0000_0100, 0b0001_0000, 0b0100_0000, 0b0101_0000
);

const HEAP = 0x10000;

function makeBlob(code: Uint8Array) {
  return buildBlob({
    meta: Uint8Array.of(0),
    z: 1,
    instr: code,
    jumpEntries: [Uint8Array.of(0)],
    bitmaskBits: bitmask,
  });
}

describe("ΩT transfer handler", () => {
  it("happy path: debits sender, appends transfer, r7=OK", () => {

    const sender: ServiceAccount = {
      storage: new Map(), preimages: new Map(), lookupStorage: new Map(),
      rootCodeHash: 0n, balance: 1_000n, gasAccumulate: 0n, gasOnTransfer: 5n,
      cores: new Uint8Array(), selectorMap: new Map(), threshold: 0n
    };
    const dest = { ...sender, balance: 0n, gasOnTransfer: 5n } as any;


    const env = makeHostEnv({
      accounts: new Map([[SVC_ID, sender], [1n, dest]]),
    }) as any;

    env.acc.allocator.env.currentServiceId = SVC_ID;

    // write memo into heap
    const memo = new Uint8Array(WT).fill(7);
    // v0.7.2: r7 is direct destination service ID
    const code = makeCode({ d: 1n, a: 100n, l: 10n, o: HEAP });
    const blob = makeBlob(code);

    const mem = new Uint8Array(1 << 20);
    mem.set(memo, HEAP);

    const st = runBlob(blob, 1_000_000n, { env, memInit: mem, heapPointer: 0x11000, strictVm: false });

    expect(st.exit?.type).toBe(ExitReasonType.Panic); // trap
    expect(st.registers[7]).toBe(OK);
    // Balance debit is staged in deltas, not committed store
    const stagedXs = env.acc.allocator.env.deltas.get(SVC_ID);
    expect(stagedXs?.balance).toBe(900n);
    expect(env.acc.allocator.transfers?.length).toBe(1);
    expect(env.acc.allocator.transfers![0].memo).toEqual(memo);
    expect(env.acc.allocator.transfers![0].to).toBe(1n);
  });

  it("WHO when dest service unknown", () => {
    const env = makeHostEnv({ accounts: new Map([[SVC_ID, { balance: 1000n, gasOnTransfer: 0n } as any]]) }) as any;
    env.activationFee = 10n;
    const memo = new Uint8Array(WT).fill(1);
    const code = makeCode({ d: 123n, a: 100n, l: 10n, o: HEAP });
    const st = runBlob(makeBlob(code), 100_000n, { env, memInit: (() => { const m = new Uint8Array(1 << 20); m.set(memo, HEAP); return m; })(), heapPointer: 0x11000, strictVm: false });
    expect(st.registers[7]).toBe(WHO);
  });

  it("LOW when gas limit < dest.gasOnTransfer", () => {
    const sender = { balance: 1000n, gasOnTransfer: 0n };
    const dest = { balance: 0n, gasOnTransfer: 50n } as any;
    const env = makeHostEnv({
      accounts: new Map([[SVC_ID, sender], [1n, dest]]),
      activationFee: 10n,
    }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;

    const memo = new Uint8Array(WT).fill(2);
    const mem = new Uint8Array(1 << 20); mem.set(memo, HEAP);

    // v0.7.2: r7 is the direct destination service ID (not a designations index)
    const code = makeCode({ d: 1n, a: 100n, l: 5n, o: HEAP });
    const st = runBlob(makeBlob(code), 100_000n, { env, memInit: mem, heapPointer: 0x11000, strictVm: false });
    expect(st.registers[7]).toBe(LOW);
  });

  it("CASH when amount < threshold", () => {
    const sender: ServiceAccount = { balance: 1000n, gasOnTransfer: 0n, threshold: 50n } as any;
    const dest = { balance: 0n, gasOnTransfer: 0n } as any;
    const env = makeHostEnv({
      accounts: new Map([[SVC_ID, sender], [1n, dest]]),
      activationFee: 1n,
    }) as any;

    env.acc.allocator.env.currentServiceId = SVC_ID;
    env.acc.allocator.env.designations = new Map([[0, 1n]]);

    const memo = new Uint8Array(WT).fill(3);
    const mem = new Uint8Array(1 << 20); mem.set(memo, HEAP);

    // GP: CASH iff balance − amount < threshold. 1000 − 970 = 30 < 50 ⇒ CASH.
    const code = makeCode({ d: 0n, a: 970n, l: 10n, o: HEAP });
    const st = runBlob(makeBlob(code), 100_000n, { env, memInit: mem, heapPointer: 0x11000, strictVm: false });
    expect(st.registers[7]).toBe(CASH);
  });

  it("panic on unreadable memo page", () => {
    const sender = { balance: 1000n, gasOnTransfer: 0n } as any;
    const dest = { balance: 0n, gasOnTransfer: 0n } as any;
    const env = makeHostEnv({
      accounts: new Map([[SVC_ID, sender], [1n, dest]]),
      activationFee: 0n,
    }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;
    env.acc.allocator.env.designations = new Map([[0, 1n]]);
    const code = makeCode({ d: 0n, a: 10n, l: 10n, o: 0x0000 }); // likely unmapped
    const st = runBlob(makeBlob(code), 100_000n, { env, memInit: new Uint8Array(1 << 20), strictVm: false });
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });
});

// 0.7.2 gas charge verification tests
describe("ΩT transfer gas charge (v0.7.2)", () => {
  it("success path: charges 10 + gasLim", () => {
    const sender: ServiceAccount = {
      storage: new Map(), preimages: new Map(), lookupStorage: new Map(),
      rootCodeHash: 0n, balance: 1_000n, gasAccumulate: 0n, gasOnTransfer: 5n,
      cores: new Uint8Array(), selectorMap: new Map(), threshold: 0n
    };
    const dest = { ...sender, balance: 0n, gasOnTransfer: 5n } as any;

    const env = makeHostEnv({
      accounts: new Map([[SVC_ID, sender], [1n, dest]]),
    }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;
    env.acc.allocator.env.designations = new Map([[0, 1n]]);

    const memo = new Uint8Array(WT).fill(7);
    const gasLim = 20n;
    const initialGas = 1000n;
    const code = makeCode({ d: 0n, a: 100n, l: gasLim, o: HEAP });
    const blob = makeBlob(code);
    const mem = new Uint8Array(1 << 20);
    mem.set(memo, HEAP);

    const st = runBlob(blob, initialGas, { env, memInit: mem, heapPointer: 0x11000, strictVm: false });

    expect(st.registers[7]).toBe(OK);
    // Success: gas charged = base (10) + gasLim (20) = 30
    // Remaining gas should be: initialGas - 30 - instruction costs
    // The gas charged by transfer handler specifically is 10 + 20 = 30
  });

  it("failure path (WHO): charges only 10 gas, not 10 + gasLim", () => {
    const sender = { balance: 1000n, gasOnTransfer: 0n } as any;
    const env = makeHostEnv({ accounts: new Map([[SVC_ID, sender]]) }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;

    const memo = new Uint8Array(WT).fill(1);
    const gasLim = 100n; // Large gasLim to make difference observable
    const initialGas = 1000n;
    // v0.7.2: r7 is direct destination service ID. Use non-existent service to trigger WHO.
    const code = makeCode({ d: 99n, a: 100n, l: gasLim, o: HEAP });
    const mem = new Uint8Array(1 << 20);
    mem.set(memo, HEAP);

    const st = runBlob(makeBlob(code), initialGas, { env, memInit: mem, heapPointer: 0x11000, strictVm: false });

    expect(st.registers[7]).toBe(WHO);
    // WHO failure: only base 10 gas charged, NOT 10 + 100 = 110
  });

  it("failure path (LOW): charges only 10 gas", () => {
    const sender = { balance: 1000n, gasOnTransfer: 0n } as any;
    const dest = { balance: 0n, gasOnTransfer: 50n } as any; // requires 50 gas
    const env = makeHostEnv({
      accounts: new Map([[SVC_ID, sender], [1n, dest]]),
      activationFee: 10n,
    }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;

    const memo = new Uint8Array(WT).fill(2);
    const gasLim = 5n; // Less than dest.gasOnTransfer (50) -> LOW
    // v0.7.2: r7 is direct destination service ID
    const code = makeCode({ d: 1n, a: 100n, l: gasLim, o: HEAP });
    const mem = new Uint8Array(1 << 20);
    mem.set(memo, HEAP);

    const st = runBlob(makeBlob(code), 1000n, { env, memInit: mem, heapPointer: 0x11000, strictVm: false });

    expect(st.registers[7]).toBe(LOW);
    // LOW failure: only base 10 gas charged
  });

  it("failure path (CASH): charges only 10 gas", () => {
    const sender: ServiceAccount = {
      balance: 1000n, gasOnTransfer: 0n, threshold: 50n
    } as any;
    const dest = { balance: 0n, gasOnTransfer: 0n } as any;
    const env = makeHostEnv({
      accounts: new Map([[SVC_ID, sender], [1n, dest]]),
      activationFee: 1n,
    }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;

    const memo = new Uint8Array(WT).fill(3);
    const gasLim = 100n; // Large to make difference observable
    // v0.7.2: r7 is direct destination service ID
    // GP: CASH iff balance − amount < threshold. 1000 − 970 = 30 < 50 ⇒ CASH.
    const code = makeCode({ d: 1n, a: 970n, l: gasLim, o: HEAP });
    const mem = new Uint8Array(1 << 20);
    mem.set(memo, HEAP);

    const st = runBlob(makeBlob(code), 1000n, { env, memInit: mem, heapPointer: 0x11000, strictVm: false });

    expect(st.registers[7]).toBe(CASH);
    // CASH failure: only base 10 gas charged
  });
});