import { buildBlob } from "../../../risc-pvm/interpreter/deblob";
import { makeHostEnv } from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { Opcodes } from "../../../risc-pvm/interpreter/instructions/opcodes";
import { runBlob } from "../../../risc-pvm/interpreter/runBlob";
import { ExitReasonType } from "../../../risc-pvm/interpreter/types";
import { HASH_BYTES, RING_START, RING_SPAN, RING_ADVANCE } from "../../../risc-pvm/interpreter/host/consts";
import { advanceAllocator, checkAlloc } from "../../../risc-pvm/interpreter/host/helpers";
import { AccEnv } from "../../../risc-pvm/interpreter/host/types";

const HEAP = 0x18000;
const GAS  = 100n;

// program for ΩN new: r7=o, r8=l, r9=g, r10=m, ecalli 9, trap
function mkCode(off=HEAP, label=1, g=1000, m=2000): Uint8Array {
  return Uint8Array.of(
    Opcodes.load_imm, 7,  off&255, off>>8&255, off>>16&255, off>>24&255,
    Opcodes.load_imm, 8,  label&255, label>>8&255, label>>16&255, label>>24&255,
    Opcodes.load_imm, 9,  g&255, g>>8&255, g>>16&255, g>>24&255,
    Opcodes.load_imm, 10, m&255, m>>8&255, m>>16&255, m>>24&255,
    Opcodes.ecalli, 18,
    Opcodes.trap
  );
}

const bitmask = Uint8Array.of(0b0100_0001,0b0001_0000,0b0000_0100, 0b0000_0101);

const mkBlob = (code: Uint8Array) =>
  buildBlob({
    meta: Uint8Array.of(0),
    jumpTbl: Uint8Array.of(0),
    z: 1,
    instr: code,
    jumpEntries: [Uint8Array.of(0)],
    bitmaskBits: bitmask,
  });

describe("ring allocator – advanceAllocator()", () => {
  it("advances by RING_ADVANCE (42) and wraps into the valid band", () => {
    // Simple advance from RING_START
    const start = RING_START;
    const next = advanceAllocator(start);
    expect(next).toBe(RING_START + RING_ADVANCE);

    // Near end of ring: should wrap around
    const nearEnd = RING_START + RING_SPAN - 10n;
    const wrapped = advanceAllocator(nearEnd);
    // (nearEnd - RING_START + 42) mod RING_SPAN + RING_START
    // = (RING_SPAN - 10 + 42) mod RING_SPAN + RING_START
    // = 32 + RING_START
    expect(wrapped).toBe(RING_START + 32n);
  });
});

describe("ΩN new handler – uses ring allocator", () => {
  it("allocates at current index and advances cursor past occupied slot", () => {
    const code = mkCode();
    const blob = mkBlob(code);

    const mem = new Uint8Array(1<<20);
    const fakeHash = new Uint8Array(HASH_BYTES).fill(0xAB);
    mem.set(fakeHash, HEAP);

    const senderId = 0xffff_ffff_ffff_ffffn;

    const senderAcct = {
      storage: new Map<string, Uint8Array>(),
      preimages: new Map<string, Uint8Array>(),
      lookupStorage: new Map<string, Uint8Array>(),
      rootCodeHash: 0n,
      balance: 1_000_000n, // well above 2·at so the new-account debit clears the GP ΩN CASH gate
      gasAccumulate: 0n,
      gasOnTransfer: 0n,
      cores: new Uint8Array(0),
      selectorMap: new Map<number, any>(),
      ticketNext: 0n,
      coresOffset: 0,
      ticketIndex: 0,
    };

    const env = makeHostEnv();
    env.putService(senderId, senderAcct as any);

    // Set allocator index to RING_START (a free slot)
    env.acc = {
      allocator: {
        index: RING_START,
        env: { deltas: new Map(), deleted: new Set(), currentServiceId: senderId } as AccEnv
      },
      session: {}
    };

    // Put a service at the advanced position so checkAlloc has to skip it
    const advancedPos = advanceAllocator(RING_START);
    env.putService(advancedPos, { ...senderAcct, balance: 0n } as any);

    const st = runBlob(blob, GAS, { env, memInit: mem, heapPointer: 0x19000, strictVm: false });

    // Handler allocates at current index (RING_START)
    expect(st.registers[7]).toBe(RING_START);
    expect(env.acc.allocator.env.deltas.has(RING_START)).toBe(true);
    // After allocation, cursor advances past the occupied advancedPos
    expect(env.acc.allocator.index).toBe(advancedPos + 1n);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("returns current index when it is free and advances cursor", () => {
    const code = mkCode();
    const blob = mkBlob(code);

    const mem = new Uint8Array(1<<20);
    const fakeHash = new Uint8Array(HASH_BYTES).fill(0xCD);
    mem.set(fakeHash, HEAP);

    const senderId = 0xffff_ffff_ffff_ffffn;

    const senderAcct = {
      storage: new Map<string, Uint8Array>(),
      preimages: new Map<string, Uint8Array>(),
      lookupStorage: new Map<string, Uint8Array>(),
      rootCodeHash: 0n,
      balance: 1_000_000n, // well above 2·at so the new-account debit clears the GP ΩN CASH gate
      gasAccumulate: 0n,
      gasOnTransfer: 0n,
      cores: new Uint8Array(0),
      selectorMap: new Map<number, any>(),
      ticketNext: 0n,
      coresOffset: 0,
      ticketIndex: 0,
    };

    const env = makeHostEnv();
    env.putService(senderId, senderAcct as any);

    // Set allocator index to RING_START
    env.acc = {
      allocator: { index: RING_START, env: { deltas: new Map(), deleted: new Set(), currentServiceId: senderId } as AccEnv },
      session: {}
    };

    const st = runBlob(blob, GAS, { env, memInit: mem, heapPointer: 0x19000, strictVm: false });

    // Handler allocates at current index (RING_START)
    expect(st.registers[7]).toBe(RING_START);
    expect(env.acc.allocator.env.deltas.has(RING_START)).toBe(true);
    // Cursor advances to checkAlloc(advanceAllocator(RING_START))
    const expectedNext = advanceAllocator(RING_START); // free slot, so checkAlloc returns it directly
    expect(env.acc.allocator.index).toBe(expectedNext);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });
});
