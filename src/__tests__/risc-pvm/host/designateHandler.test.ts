import { buildBlob } from "../../../risc-pvm/interpreter/deblob";
import { SVC_ID, OK, PAYLOAD_BYTES, HUH } from "../../../risc-pvm/interpreter/host/consts";
import { decodeDesignationsVector } from "../../../risc-pvm/interpreter/host/helpers";
import { makeHostEnv } from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { AccEnv } from "../../../risc-pvm/interpreter/host/types";
import { Opcodes } from "../../../risc-pvm/interpreter/instructions/opcodes";
import { runBlob } from "../../../risc-pvm/interpreter/runBlob";
import { ExitReasonType } from "../../../risc-pvm/interpreter/types";

const HEAP = 0x18000;

function code(ptr = HEAP) {
  return Uint8Array.of(
    Opcodes.load_imm, 7, ptr&255, ptr>>8&255, ptr>>16&255, ptr>>24&255,
    Opcodes.ecalli, 16,
    Opcodes.trap
  );
}

const mask = Uint8Array.of(0b0100_0001,0b0000_0001);
const mkBlob = (c:Uint8Array)=>
  buildBlob({meta:Uint8Array.of(0),jumpTbl:Uint8Array.of(0),z:1,
             instr:c,jumpEntries:[Uint8Array.of(0)],bitmaskBits:mask});

describe("ΩD designate handler", () => {
  it("stores designations inside the service account", () => {
    const mem  = new Uint8Array(1<<20);
    const payload = new Uint8Array(PAYLOAD_BYTES).map((_,i)=>i&0xff);
    mem.set(payload, HEAP);

    const env = makeHostEnv({
      initAcc: { allocator: { index: 0n, env: { deltas: new Map<bigint, any>(), currentServiceId: SVC_ID } }, session: {} }
    });
    // xs (currentServiceId) must equal the designator privilege (xe.v = designatorId) to get OK.
    // makeHostEnv's hydration doesn't thread designatorId through initAcc, so seed it directly
    // (same pattern the assign-handler tests use for assignServiceAccount).
    (env.acc.allocator.env as AccEnv).designatorId = SVC_ID;
    const st  = runBlob(mkBlob(code()), 100n, { env, memInit: mem, heapPointer: 0x19000, strictVm: false });

    const expected = decodeDesignationsVector(payload)!;

    expect(st.registers[7]).toBe(OK);
    expect(env.acc.allocator.env.designations).toEqual(expected.designations);
    expect(env.acc.allocator.env.designationEntries).toBeDefined();
    expect(env.acc.allocator.env.designationsRaw).toEqual(payload);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);

  });

  it("HUH when caller is not the designator privilege", () => {
    const mem  = new Uint8Array(1<<20);
    const payload = new Uint8Array(PAYLOAD_BYTES).map((_,i)=>i&0xff);
    mem.set(payload, HEAP);

    const env = makeHostEnv({
      initAcc: { allocator: { index: 0n, env: { deltas: new Map<bigint, any>(), currentServiceId: SVC_ID } }, session: {} }
    });
    // designatorId set to a DIFFERENT service than the caller -> HUH, no mutation.
    (env.acc.allocator.env as AccEnv).designatorId = SVC_ID + 1n;
    const st  = runBlob(mkBlob(code()), 100n, { env, memInit: mem, heapPointer: 0x19000, strictVm: false });

    expect(st.registers[7]).toBe(HUH);
    expect(env.acc.allocator.env.designations?.size ?? 0).toBe(0);
    expect(env.acc.allocator.env.designationsRaw).toBeUndefined();
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("panics on OOB payload read", () => {
    const mem = new Uint8Array(1 << 20);

    // a pointer that forces readBytes past the end of mem
    const nearEnd = (1 << 20) - (PAYLOAD_BYTES - 1); // one byte short -> OOB

    const st = runBlob(mkBlob(code(nearEnd)), 100n, {
      env: makeHostEnv({ initAcc: { allocator: { index: 0n, env: { deltas: new Map<bigint, any>(), currentServiceId: SVC_ID }, }, session: {} } }),
      memInit: mem,
      strictVm: false,
    });

    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

});
