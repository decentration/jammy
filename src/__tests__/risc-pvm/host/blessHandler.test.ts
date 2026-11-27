import { buildBlob } from "../../../risc-pvm/interpreter/deblob";
import { OK, NONE, C } from "../../../risc-pvm/interpreter/host/consts";
import { makeHostEnv } from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { Opcodes } from "../../../risc-pvm/interpreter/instructions/opcodes";
import { runBlob } from "../../../risc-pvm/interpreter/runBlob";
import { ExitReasonType } from "../../../risc-pvm/interpreter/types";

const HEAP = 0x18000;
const GAS  = 200n;

// GP B.19-B.20: ΩB bless handler
// Registers: [m, a, v, r, o, n] = φ7...+6
//   m = manager service ID (r7)
//   a = memory offset for assign array, C × 4 bytes (r8)
//   v = designate service ID (r9)
//   r = register service ID (r10)
//   o = memory offset for always-accumulate entries, n × 12 bytes (r11)
//   n = count of always-accumulate entries (r12)

function codeBless(
  manager: number, assignOff: number, designate: number,
  register: number, alwaysAccOff: number, count: number
): Uint8Array {
  // Load registers r7-r12 with the parameters, then ecalli 14
  const li = (reg: number, val: number) => [
    Opcodes.load_imm, reg, val & 0xff, (val >> 8) & 0xff, (val >> 16) & 0xff, (val >> 24) & 0xff
  ];
  return Uint8Array.of(
    ...li(7, manager),
    ...li(8, assignOff),
    ...li(9, designate),
    ...li(10, register),
    ...li(11, alwaysAccOff),
    ...li(12, count),
    Opcodes.ecalli, 14,
    Opcodes.trap
  );
}

// Generate bitmask for the code: mark each load_imm (6 bytes) and ecalli (2 bytes) + trap (1 byte)
// 6 load_imm instructions × 6 bytes = 36 bytes + ecalli (2) + trap (1) = 39 bytes
// Bit positions where opcodes start: 0, 6, 12, 18, 24, 30, 36, 38
function makeMask(codeLen: number, opcodePositions: number[]): Uint8Array {
  const bytes = Math.ceil(codeLen / 8);
  const mask = new Uint8Array(bytes);
  for (const pos of opcodePositions) {
    mask[pos >>> 3] |= 1 << (pos & 7);
  }
  return mask;
}
// For codeBless: 6 × load_imm(6B each) at 0,6,12,18,24,30 + ecalli at 36 + trap at 38
const BLESS_OPCODE_POS = [0, 6, 12, 18, 24, 30, 36, 38];

function makeBlob(code: Uint8Array): Uint8Array {
  return buildBlob({
    meta: Uint8Array.of(0), jumpTbl: Uint8Array.of(0), z: 1,
    instr: code, jumpEntries: [Uint8Array.of(0)],
    bitmaskBits: makeMask(code.length, BLESS_OPCODE_POS)
  });
}

describe("ΩB bless handler (GP B.19-B.20)", () => {
  it("happy-path: sets manager, assign, designate, register, always_acc", () => {
    const mem = new Uint8Array(1 << 20);

    // Assign array at HEAP: C service IDs (u32 LE each)
    // C=2 for tiny chain
    const assignOff = HEAP;
    const dv = new DataView(mem.buffer);
    dv.setUint32(assignOff, 100, true);       // assign[0] = service 100
    dv.setUint32(assignOff + 4, 200, true);   // assign[1] = service 200

    // Always-accumulate entries at HEAP + 0x100: 2 entries, each 12 bytes (u32 svcId + u64 gas)
    const alwaysOff = HEAP + 0x100;
    dv.setUint32(alwaysOff, 42, true);        // entry 0: svcId = 42
    dv.setUint32(alwaysOff + 4, 5000, true);  // entry 0: gas low = 5000
    dv.setUint32(alwaysOff + 8, 0, true);     // entry 0: gas high = 0
    dv.setUint32(alwaysOff + 12, 99, true);   // entry 1: svcId = 99
    dv.setUint32(alwaysOff + 16, 10000, true); // entry 1: gas low = 10000
    dv.setUint32(alwaysOff + 20, 0, true);    // entry 1: gas high = 0

    const env = makeHostEnv();
    env.acc.allocator.env.currentServiceId = 0n;

    const code = codeBless(7, assignOff, 8, 9, alwaysOff, 2);
    const st = runBlob(makeBlob(code), GAS, { env, memInit: mem, heapPointer: 0x19000, strictVm: false });

    // bless returns OK in r7
    expect(st.registers[7]).toBe(OK);

    // blessResult should be staged in the allocator env
    const br = (env.acc.allocator.env as any).blessResult;
    expect(br).toBeTruthy();
    expect(br.manager).toBe(7);
    expect(br.designate).toBe(8);
    expect(br.register).toBe(9);
    expect(br.assign).toEqual([100, 200]);
    expect(br.alwaysAcc).toHaveLength(2);
    expect(br.alwaysAcc[0].id).toBe(42);
    expect(br.alwaysAcc[0].gas).toBe(5000n);
    expect(br.alwaysAcc[1].id).toBe(99);
    expect(br.alwaysAcc[1].gas).toBe(10000n);
  });

  it("bless with no always-accumulate entries", () => {
    const mem = new Uint8Array(1 << 20);

    // Assign array at HEAP: C=2 entries
    const assignOff = HEAP;
    const dv = new DataView(mem.buffer);
    dv.setUint32(assignOff, 0, true);
    dv.setUint32(assignOff + 4, 0, true);

    const env = makeHostEnv();
    env.acc.allocator.env.currentServiceId = 0n;

    const code = codeBless(1, assignOff, 2, 3, HEAP + 0x200, 0);
    const st = runBlob(makeBlob(code), GAS, { env, memInit: mem, heapPointer: 0x19000, strictVm: false });

    expect(st.registers[7]).toBe(OK);
    const br = (env.acc.allocator.env as any).blessResult;
    expect(br.manager).toBe(1);
    expect(br.designate).toBe(2);
    expect(br.register).toBe(3);
    expect(br.assign).toEqual([0, 0]);
    expect(br.alwaysAcc).toHaveLength(0);
  });
});
