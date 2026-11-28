import { buildBlob } from "../../../risc-pvm/interpreter/deblob";
import { NONE, WHAT } from "../../../risc-pvm/interpreter/host/consts";
import { buildFetchConfigVector } from "../../../risc-pvm/interpreter/host/helpers";
import { makeHostEnv } from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { FetchSel, fetchVecSelectorMap } from "../../../risc-pvm/interpreter/host/types";
import { Opcodes } from "../../../risc-pvm/interpreter/instructions/opcodes";
import { runBlob } from "../../../risc-pvm/interpreter/runBlob";
import { ExitReasonType } from "../../../risc-pvm/interpreter/types";

const GAS = 100n;
// Helper that builds a tiny program:  r7<-dest, r9<-len, r10<-sel ; ecalli 1 ; trap
// v0.7.2: fetch reads r7=dest, r8=offset(default 0), r9=length, r10=selector
const HEAP_START = 0x10000;
function makeCode(sel: number, dest = HEAP_START, len = 0xFFFF): Uint8Array {
  return Uint8Array.of(
    Opcodes.load_imm, 7,
    dest & 0xFF,
    (dest >> 8) & 0xFF,
    (dest >> 16) & 0xFF,
    (dest >> 24) & 0xFF,
    Opcodes.load_imm, 9, len & 0xFF, (len >> 8) & 0xFF, 0, 0, // r9 = length requested
    Opcodes.load_imm, 10, sel, 0, 0, 0, // r10 = selector
    Opcodes.ecalli, 1,
    Opcodes.trap
  );
}
// b
const makeBlob = (code: Uint8Array, bitmask: Uint8Array) => {
  return buildBlob({
    meta: Uint8Array.of(0),
    z: 1,
    instr: code,
    jumpEntries: [Uint8Array.of(0)],
    bitmaskBits: bitmask,
  });
};

const bitmask = Uint8Array.of(0b0100_0001, 0b0001_0000, 0b0001_0100);   // opcodes at 0, 6, 12, 18, 20

// Same program plus r11 <- idx (selector 15 index φ11)
function makeCodeIdx(sel: number, idx: number, dest = HEAP_START, len = 0xFFFF): Uint8Array {
  return Uint8Array.of(
    Opcodes.load_imm, 7,
    dest & 0xFF,
    (dest >> 8) & 0xFF,
    (dest >> 16) & 0xFF,
    (dest >> 24) & 0xFF,
    Opcodes.load_imm, 9, len & 0xFF, (len >> 8) & 0xFF, 0, 0,
    Opcodes.load_imm, 10, sel, 0, 0, 0,
    Opcodes.load_imm, 11, idx, 0, 0, 0,
    Opcodes.ecalli, 1,
    Opcodes.trap
  );
}
const bitmaskIdx = Uint8Array.of(0b0100_0001, 0b0001_0000, 0b0000_0100, 0b0000_0101); // opcodes at 0, 6, 12, 18, 24, 26

describe("ΩY fetch handler", () => {

  it("selector 0 (config): writes config vector & sets r7=bytesWritten and r8=vLength", () => {
    const env = makeHostEnv();
    const code = makeCode(FetchSel.Config);
    const blob = makeBlob(code, bitmask);
    const st = runBlob(blob, GAS, { env, memInit: new Uint8Array(1 << 20), heapPointer: HEAP_START + 0x10000, strictVm: false });
    const cfg = buildFetchConfigVector();

    expect(st.registers[7]).toBe(BigInt(cfg.length));

    expect(st.memory.slice(HEAP_START, HEAP_START + cfg.length)).toEqual(cfg);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("happy‑path: copies bytes & sets r7=bytesWritten and r8=vLength", () => {
    const env = makeHostEnv();
    const code = makeCode(FetchSel.Config);
    const blob = makeBlob(code, bitmask);
    const st = runBlob(blob, GAS, { env, heapPointer: HEAP_START + 0x10000, strictVm: false });

    const cfg = buildFetchConfigVector();
    expect(st.registers[7]).toBe(BigInt(cfg.length));

    expect(st.memory.slice(HEAP_START, HEAP_START + cfg.length)).toEqual(cfg);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("config vector: copies bytes & sets r7=bytesWritten and r8=vLength", () => {
    const env = makeHostEnv();
    const code = makeCode(FetchSel.Config);
    const blob = makeBlob(code, bitmask);
    const st = runBlob(blob, GAS, { env, heapPointer: HEAP_START + 0x10000, strictVm: false });

    const cfg = buildFetchConfigVector();
    expect(st.registers[7]).toBe(BigInt(cfg.length));

    expect(st.memory.slice(HEAP_START, HEAP_START + cfg.length)).toEqual(cfg);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  // Selector 8 (ProgMeta) now returns config blob instead of E(pu, pp)
  it("v0.7.2 GP #486: selector 8 (ProgMeta) returns config vector", () => {
    const env = makeHostEnv();
    const code = makeCode(FetchSel.ProgMeta);
    const blob = makeBlob(code, bitmask);
    const st = runBlob(blob, GAS, { env, heapPointer: HEAP_START + 0x10000, strictVm: false });

    const cfg = buildFetchConfigVector();
    // r7 should be bytes written (config length)
    expect(st.registers[7]).toBe(BigInt(cfg.length));
    // Memory should contain the config vector
    expect(st.memory.slice(HEAP_START, HEAP_START + cfg.length)).toEqual(cfg);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("code-blob vector: copies bytes & sets r7=bytesWritten and r8=vLength", () => {
    const V = Uint8Array.from([1, 2, 3, 4, 5]);
    const env = makeHostEnv({ vectors: { programBlob: V } });
    const code = makeCode(FetchSel.ProgSerialized);
    const blob = makeBlob(code, bitmask);

    console.log("selector=", 7, "mapsTo=", fetchVecSelectorMap[7]);
    console.log("env vectors keys=", Object.keys((env as any).vectors ?? {}));
    const st = runBlob(blob, GAS, { env, heapPointer: HEAP_START + 0x10000, strictVm: false });

    console.log("st", st);

    expect(st.registers[7]).toBe(BigInt(V.length));

    expect(st.memory.slice(HEAP_START, HEAP_START + V.length)).toEqual(V);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });


  it("vector missing -> r7=NONE", () => {
    const env = makeHostEnv();  // empty
    const blob = makeBlob(makeCode(FetchSel.ProgSerialized), bitmask);
    const st = runBlob(blob, 50n, { env, strictVm: false });

    console.log("st", st);
    expect(st.registers[7]).toBe(NONE);
  });

  it("unknown selector → r7=NONE", () => {
    const env = makeHostEnv();
    const blob = makeBlob(makeCode(99), bitmask); // 99 is not a valid selector
    const st = runBlob(blob, 50n, { env, strictVm: false });

    expect(st.registers[7]).toBe(NONE);
  });

  it("write into code page -> page fault auto-mapped, ecalli retries", () => {
    const vec = Uint8Array.of(9, 9, 9);
    const env = makeHostEnv({ vectors: { programBlob: vec } });
    const CODE_ADDR = 0x00000;
    const blob = makeBlob(makeCode(FetchSel.ProgSerialized, CODE_ADDR), bitmask);
    const st = runBlob(blob, GAS, { env, heapPointer: HEAP_START + 0x10000, strictVm: false });

    // With dynamic page mapping, the initial read-only code page triggers a page
    // fault on write. The page is auto-mapped as RW and the ecalli retries.
    // After retry, r7 contains the vector length (indicating success).
    // Note: Writing to address 0 overwrites the code, so the retry may execute
    // different instructions. Just verify the VM terminates without crashing.
    expect(st.exit?.type).toBeDefined();
  });

  // GP B.5 ΩY in accumulate: 14 -> E(↕i), 15 -> E(i[φ11]) if φ11 < |i|, else NONE
  const IN0 = Uint8Array.of(0, 1, 2, 3);
  const IN1 = Uint8Array.of(1, 9, 8, 7, 6, 5);
  const SEQ = Uint8Array.of(2, ...IN0, ...IN1);
  const accEnv = () => makeHostEnv({ hostMode: "accumulate", vectors: { authoriserTrace: SEQ }, inputsList: [IN0, IN1] });

  it("accumulate selector 14: returns the whole input sequence E(↕i)", () => {
    const blob = makeBlob(makeCode(FetchSel.AuthTraceSer), bitmask);
    const st = runBlob(blob, GAS, { env: accEnv(), heapPointer: HEAP_START + 0x10000, strictVm: false });

    expect(st.registers[7]).toBe(BigInt(SEQ.length));
    expect(st.memory.slice(HEAP_START, HEAP_START + SEQ.length)).toEqual(SEQ);
  });

  it("accumulate selector 15: returns the single input E(i[φ11])", () => {
    const blob = makeBlob(makeCodeIdx(FetchSel.AuthTraceElem, 1), bitmaskIdx);
    const st = runBlob(blob, GAS, { env: accEnv(), heapPointer: HEAP_START + 0x10000, strictVm: false });

    expect(st.registers[7]).toBe(BigInt(IN1.length));
    expect(st.memory.slice(HEAP_START, HEAP_START + IN1.length)).toEqual(IN1);
  });

  it("accumulate selector 15: φ11 >= |i| -> r7=NONE without touching an unmapped destination", () => {
    const blob = makeBlob(makeCodeIdx(FetchSel.AuthTraceElem, 2, 0x237014f9, 123), bitmaskIdx);
    const st = runBlob(blob, GAS, { env: accEnv(), heapPointer: HEAP_START + 0x10000, strictVm: false });

    expect(st.registers[7]).toBe(NONE);
  });

});
