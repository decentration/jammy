import { buildBlob }       from "../../../risc-pvm/interpreter/deblob";
import { makeHostEnv }     from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { Opcodes }         from "../../../risc-pvm/interpreter/instructions/opcodes";
import { runBlob }         from "../../../risc-pvm/interpreter/runBlob";
import { ExitReasonType }  from "../../../risc-pvm/interpreter/types";
import { NONE }       from "../../../risc-pvm/interpreter/host/consts";
import { makeAcc, makeOpcodeBitmask, mkService } from "./helpers";

const HASH_ADDR = 0x18000; // 32‑byte hash
const DEST_ADDR = 0x19000;
const BAD_ADDR  = 0x20000; // unmapped
const XS_ID = 0x9999_9999_9999n;

function makeCode(): Uint8Array {
  return Uint8Array.of(
    Opcodes.load_imm_64, 7, 0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff, // r7  service index (WILDCARD)
    Opcodes.load_imm, 8, HASH_ADDR&255, HASH_ADDR>>8&255, HASH_ADDR>>16&255, HASH_ADDR>>24&255, // r8  hash address
    Opcodes.load_imm, 9, DEST_ADDR&255, DEST_ADDR>>8&255, DEST_ADDR>>16&255, DEST_ADDR>>24&255, // r9  destination address
    Opcodes.load_imm,10, 0,0,0,0,      // r10 f‑off = 0
    Opcodes.load_imm,11, 0xff,0xff,0,0, // r11 len = 65535 (large enough to copy entire preimage)
    Opcodes.ecalli, 2,   // ΩL
    Opcodes.trap
  );
}

const bitmask = makeOpcodeBitmask(makeCode(), [0, 10, 16, 22, 28, 34, 36]);

const blob = (code: Uint8Array = makeCode()) =>
  buildBlob({ meta:Uint8Array.of(0), jumpTbl:Uint8Array.of(0), z:1, instr:code, jumpEntries:[Uint8Array.of(0)], bitmaskBits:bitmask });

describe("ΩL lookup handler", () => {
  it("happy‑path copies pre‑image, r7 = vLength", () => {
    const HASH  = new Uint8Array(32).fill(7); // dummy hash
    const VALUE = Uint8Array.from([9,8,7,6,5]);

    const mem   = new Uint8Array(1<<20);
    mem.set(HASH, HASH_ADDR);

    const env   = makeHostEnv({now: 0n, initAcc: makeAcc(XS_ID)});

    // GP ΩL: a WILD (own-service) lookup resolves against the service's OWN a_p, so seed the
    // preimage into XS_ID's preimage dictionary — not a global cross-service map.
    env.putService(XS_ID, mkService(0n, 0n, 0n, {
      preimages: new Map<string, Uint8Array>().set(Buffer.from(HASH).toString("hex"), VALUE),
    }));

    const st = runBlob(blob(), 100n, { env, memInit: mem, strictVm: false, heapPointer: DEST_ADDR + 0x1000 });

    expect(st.registers[7]).toBe(BigInt(VALUE.length));
    expect(st.memory.slice(DEST_ADDR, DEST_ADDR+VALUE.length)).toEqual(VALUE);
    expect(st.exit?.type).toBe(ExitReasonType.Panic); 
  });

  it("hash absent -> r7 = NONE", () => {
    const mem = new Uint8Array(1<<20);
    mem.set(new Uint8Array(32).fill(1), HASH_ADDR);

    const env = makeHostEnv();
    const st  = runBlob(blob(), 100n, { env, memInit: mem, strictVm: false });

    expect(st.registers[7]).toBe(NONE);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("hash bytes unmapped -> Panic", () => {
    const mem = new Uint8Array(1<<20);  // HASH_ADDR empty
    const env = makeHostEnv();
    const st  = runBlob(blob(), 100n, { env, memInit: mem, strictVm: false });

    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("unknown service index -> r7 = NONE", () => {
    const bad = Uint8Array.from(makeCode());
    bad[2] = 42; // r7 low byte = 42
    const mem = new Uint8Array(1<<20);
    mem.set(new Uint8Array(32).fill(1), HASH_ADDR);

    const st = runBlob(blob(bad), 100n, { env: makeHostEnv(), memInit: mem, strictVm: false, heapPointer: DEST_ADDR + 0x1000 });

    expect(st.registers[7]).toBe(NONE);
  });

  it("dest in R/O page -> Panic", () => {
    const bad = Uint8Array.from(makeCode());
    bad[17] = BAD_ADDR &255; 
    bad[18] = BAD_ADDR>>8&255;  // patch r9 immediate
    bad[19] = BAD_ADDR>>16&255; 
    bad[20] = BAD_ADDR>>24&255;

    const mem = new Uint8Array(1<<20);
    mem.set(new Uint8Array(32).fill(2), HASH_ADDR);

    const st = runBlob(blob(bad), 100n, { env: makeHostEnv(), memInit: mem, strictVm: false });

    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });
});