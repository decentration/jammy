import { Opcodes } from "../../../risc-pvm/interpreter/instructions/opcodes";
import { runBlob } from "../../../risc-pvm/interpreter/runBlob";
import { makeHostEnv } from "../../../risc-pvm/interpreter/host/hostEnvInterface";
import { ExitReasonType } from "../../../risc-pvm/interpreter/types";
import { OK, WHO, HUH, SVC_ID, HASH_BYTES, D } from "../../../risc-pvm/interpreter/host/consts";
import { DesignationEntry, EjectWitnessTuple, ServiceAccount, DESIGNATION_ROLE_EJECT, } from "../../../risc-pvm/interpreter/host/types";
import { le32, le32ToBigInt, le64, makeBlob, makePayer, mkService } from "./helpers";
import { toLE } from "../../../risc-pvm/interpreter/instructions/helpers";
import { ledgerPut } from "../../../risc-pvm/interpreter/host/handlers/accumulate/helpers";
import { rawLookupStatus } from "../../../stf/accumulate/helpers/rawLookupStatus";
import { makeStateKey } from "../../../state/serialization/key";
import { concatAll } from "../../../codecs";
import { hash } from "../../../utils/crypto";
import { u32 } from "scale-ts";

const HEAP = 0x18000;
const NOW  = 1_000_000n;  // t
const BIG_ENOUGH_MEM = 1 << 20;
const GAS  = 100_000n;
const EJECT_DELAY = BigInt(D); // D = 19,200

function prog(d: bigint, o: number): Uint8Array {
  return Uint8Array.of(
    Opcodes.load_imm_64, 7, ...le64(d),
    Opcodes.load_imm,    8, ...le32(o),
    Opcodes.ecalli, 21,
    Opcodes.trap
  );
}

const bitmask = Uint8Array.of(0b0000_0001, 0b0000_0100, 0b0000_0101);


describe("ΩJ eject handler", () => {
    it("happy path -> OK (d.rootCodeHash matches E32(xs), di=2, witness present and y < t-D)", () => {
    const env = makeHostEnv({ accounts: new Map() }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;

    // The handler expects d.rootCodeHash = E32(currentServiceId).
    // For SVC_ID=0, expectedCodeHash is all zeros -> expectedAsBigInt = 0n
    const expectedRootCodeHash = 0n;

    // xs is payer
    const xs = mkService(SVC_ID, 0n, 0n);
    env.putService(SVC_ID, xs);

    // d MUST have rootCodeHash matching E32(xs) = 0n
    const dId = 42n;
    const d = mkService(dId, expectedRootCodeHash, 5n);
    // Handler checks d.storageItems === 2 (di != 2 -> HUH)
    (d as any).storageItems = 2;
    // Handler derives l = max(81, d.storedOctets) - 81
    (d as any).storedOctets = 81n; // l = max(81, 81) - 81 = 0
    d.lookupStorage ??= new Map();
    env.putService(dId, d);
    env.acc.allocator.env.deltas.set(dId, d);

    // 32-byte hash in memory
    const h = new Uint8Array(32).map((_, i) => (i * 7) & 0xff);

    // witness (h,l=0) -> [x,y] in d.ledger; choose old y so y < t - D
    const keyHex = Buffer.from(h).toString("hex");
    const stagedD = env.acc.allocator.env.deltas.get(dId)!;
    ledgerPut(stagedD, keyHex, 0, mkWitness(0n, 1n)); // y=1, small enough

    // make now large so y < now - D holds
    env.now = () => 10_000_000n;

    const bitmask = Uint8Array.of(0b0000_0001, 0b0000_0100, 0b0000_0101);

    // program and memory
    const blob = makeBlob(prog(dId, HEAP), bitmask);
    const mem  = new Uint8Array(1 << 20);
    mem.set(h, HEAP);

    const st = runBlob(blob, GAS, { env, heapPointer: 0x19000, memInit: mem, strictVm: false });

    expect(st.exit?.type).toBe(ExitReasonType.Panic);
    expect(st.registers[7]).toBe(OK);
  });

  it("panic when 32B hash unreadable", () => {
    const xsId = SVC_ID;
    const env = makeHostEnv({
      now: NOW,
      accounts: new Map([
        [xsId, makePayer(xsId, 0n, 0n)],
        [1n,   makePayer(1n, 0n, 0n, 81)], // d with coresOffset=81 
      ]),
      initAcc: { allocator: { env: { currentServiceId: xsId, designationEntries: new Map() } } } as any,
    });

    const xe = env.acc.allocator.env as any;

    if (!xe.designationEntries) xe.designationEntries = new Map<bigint, DesignationEntry>();

    const bitmask = Uint8Array.of(0b0000_0001, 0b0000_0100, 0b0000_0101);
    const st = runBlob(makeBlob(prog(1n, 0x20), bitmask), GAS, { env, heapPointer: 0x19000, memInit: new Uint8Array(BIG_ENOUGH_MEM), strictVm: false },);
    expect(st.exit?.type).toBe(ExitReasonType.Panic);
  });

  it("WHO when dest is payer (d == xs) or entry missing or dc != E32(xs)", () => {
    const xsId = 0xAAAn; 
    const payer = makePayer(xsId, 0n, 0n); // payer is xs;
    // set E32(xs) to some H1; provide a different H2 in memory to force mismatch
    const H1 = new Uint8Array(32).fill(0x42);
    let root = 0n; 
    root = le32ToBigInt(H1); // E32(xs) = H1

    payer.rootCodeHash = root;

    const env = makeHostEnv({
      now: NOW,
      accounts: new Map([[xsId, payer]]),
      initAcc: { allocator: { env: { currentServiceId: xsId, designationEntries: new Map() } } } as any,
    });

    const xe = env.acc.allocator.env as any;

    if (!xe.designationEntries) xe.designationEntries = new Map<bigint, DesignationEntry>();

    // case 1: d == xs -> WHO
    const mem1 = new Uint8Array(BIG_ENOUGH_MEM); mem1.set(H1, HEAP);
    const st1 = runBlob(makeBlob(prog(xsId, HEAP), bitmask), GAS, { env, heapPointer: 0x19000, memInit: mem1, strictVm: false });
    expect(st1.registers[7]).toBe(WHO);

    // case 2: entry missing -> WHO
    const dId = 0xBBBn;
    const mem2 = new Uint8Array(BIG_ENOUGH_MEM); mem2.set(H1, HEAP);
    const st2 = runBlob(makeBlob(prog(dId, HEAP), bitmask), GAS, { env, heapPointer: 0x19000, memInit: mem2, strictVm: false });
    expect(st2.registers[7]).toBe(WHO);

    // case 3: dc != E32(xs) -> WHO
    // add entry but set boundCodeHash32 != H1
    const H2 = new Uint8Array(32).fill(0x99);
    const entry: DesignationEntry = { boundCodeHash32: H2, role: DESIGNATION_ROLE_EJECT, witnessBaseOffset: 81, witnessIndex: new Map() };
    (env.acc.allocator.env as any).designationEntries.set(dId, entry);

    const mem3 = new Uint8Array(BIG_ENOUGH_MEM); mem3.set(H1, HEAP); // memory has H1, entry has H2 => mismatch
    const st3 = runBlob(makeBlob(prog(dId, HEAP), bitmask), GAS, { env, heapPointer: 0x19000, memInit: mem3, strictVm: false });
    expect(st3.registers[7]).toBe(WHO);
  });


  it("HUH when di != 2 (storageItems check)", () => {
    const env = makeHostEnv({ accounts: new Map() }) as any;
    env.acc.allocator.env.currentServiceId = SVC_ID;

    // The handler checks d.storageItems !== 2 -> HUH
    // Set up d with matching rootCodeHash but wrong storageItems
    const dId = 42n;
    const dService = mkService(dId, 0n, 0n); // rootCodeHash=0n matches E32(SVC_ID=0)
    (dService as any).storageItems = 1; // NOT 2 -> triggers HUH
    dService.lookupStorage = new Map();
    env.acc.allocator.env.deltas.set(dId, dService);

    // xs must exist
    const payer = mkService(SVC_ID, 0n, 0n);
    env.putService(SVC_ID, payer);

    // init memory with a hash
    const H = new Uint8Array(32).map((_, i) => (i * 7) & 0xff);
    const mem = new Uint8Array(1 << 20);
    mem.set(H, HEAP);

    const st = runBlob(makeBlob(prog(dId, HEAP), bitmask), GAS, { env, heapPointer: 0x19000, memInit: mem, strictVm: false });

    expect(st.exit?.type).toBe(ExitReasonType.Panic);
    expect(st.registers[7]).toBe(HUH);
  });


  function mkWitness(x: bigint, y: bigint): Uint8Array {
    const t = new Uint8Array(16);
    t.set(toLE(x, 8), 0);
    t.set(toLE(y, 8), 8);
    return t;
  }

  it("happy path: stages survivor in deltas and tombstones ejected id; persistent store unchanged", () => {
    // set up current service (xs) and candidate (d)
    const xsId = SVC_ID;  // payer/current service (SVC_ID = 0n)
    const dId  = 42n;     // candidate service to eject

    const xsStartBal = 10n;
    const dStartBal  = 7n;

    // Handler expects d.rootCodeHash = E32(currentServiceId=0) = 0n
    const xs = mkService(xsId, 0n, xsStartBal);
    const d  = mkService(dId, 0n, dStartBal);
    // Handler checks d.storageItems === 2
    (d as any).storageItems = 2;
    // Handler derives l = max(81, d.storedOctets) - 81; use 81 -> l=0
    (d as any).storedOctets = 81n;

    const env = makeHostEnv({
      now: 10_000_000n, // large so y < t - D is satisfied
      accounts: new Map<bigint, ServiceAccount>([
        [xsId, xs],
        [dId,  d],
      ]),
    });

    // Set current service id in the accumulation context
    env.acc.allocator.env.currentServiceId = xsId;

    // stage d, candidate must be in (xe).d
    env.acc.allocator.env.deltas.set(dId, d);

    const h = new Uint8Array(HASH_BYTES).map((_, i) => (i * 7) & 0xff);
    const mem = new Uint8Array(1 << 20);
    mem.set(h, HEAP);

    // Provide witness (h,l=0) -> [x,y] in d.ledger
    const hKey = Buffer.from(h).toString("hex");
    const stagedD = env.acc.allocator.env.deltas.get(dId)!;
    ledgerPut(stagedD, hKey, 0, mkWitness(0n, 1n)); // y=1, well below t-D

    const blob = makeBlob(prog(dId, HEAP), bitmask);
    const st = runBlob(blob, GAS, { env, heapPointer: 0x19000, memInit: mem, strictVm: false });

    expect(st.exit?.type).toBe(ExitReasonType.Panic);
    expect(st.registers[7]).toBe(OK);

    //  persistent store remains unchanged
    const xsAfterPersist = env.getService(xsId)!;
    const dAfterPersist  = env.getService(dId)!;
    expect(xsAfterPersist.balance).toBe(xsStartBal);
    expect(dAfterPersist.balance).toBe(dStartBal);

    // staged updates live in the accumulation overlay
    const deltas = env.acc.allocator.env.deltas;
    const deleted = (env.acc.allocator.env as any).deleted as Set<bigint> | undefined;

    // survivor (xs) staged with increased balance
    const stagedXs = deltas.get(xsId) as ServiceAccount | undefined;
    expect(stagedXs).toBeDefined();
    expect(stagedXs!.balance).toBe(xsStartBal + dStartBal);

    // ejected id should be tombstoned
    expect(deleted).toBeDefined();
    expect(deleted!.has(dId)).toBe(true);
    expect(deltas.has(dId)).toBe(false);
  });

  // Fuzzer raw-C3 path: d_l[(h,l)] is only in d's raw trie entries, key C3(d, H(E4(l) ⌢ h)),
  // value E(↕[E4(x), E4(y)]); d.ledger is empty.
  function rawEjectCase(deleted: boolean) {
    const xsId = SVC_ID;
    const dId  = 42n;
    const xs = mkService(xsId, 0n, 10n);
    const d  = mkService(dId, 0n, 7n);
    (d as any).storageItems = 2;
    (d as any).storedOctets = 81n; // l = 0
    const env = makeHostEnv({
      now: 10_000_000n,
      accounts: new Map<bigint, ServiceAccount>([[xsId, xs], [dId, d]]),
    });
    env.acc.allocator.env.currentServiceId = xsId;

    const h = new Uint8Array(HASH_BYTES).map((_, i) => (i * 7) & 0xff);
    const key = makeStateKey(u32.enc(Number(dId)), hash(concatAll(u32.enc(0), h)));
    const dData: any = { _rawC3: [[key, Uint8Array.of(2, ...le32(0), ...le32(1))]] };
    // forget expunged (h,l) in an earlier invocation this block
    if (deleted) dData._deletedPreimageKeys = [{ hash: h, z: 0 }];
    env.queryAvailabilityOf = (sid, hh, z) => sid === dId ? rawLookupStatus(dData, hh, z) : undefined;

    const mem = new Uint8Array(1 << 20);
    mem.set(h, HEAP);
    const st = runBlob(makeBlob(prog(dId, HEAP), bitmask), GAS, { env, heapPointer: 0x19000, memInit: mem, strictVm: false });
    return { st, env, dId };
  }

  it("raw lookup entry [x,y] with y < t-D -> OK and d is tombstoned", () => {
    const { st, env, dId } = rawEjectCase(false);
    expect(st.registers[7]).toBe(OK);
    expect((env.acc.allocator.env as any).deleted?.has(dId)).toBe(true);
  });

  it("raw lookup entry expunged earlier this block -> HUH and d stays", () => {
    const { st, env, dId } = rawEjectCase(true);
    expect(st.registers[7]).toBe(HUH);
    expect((env.acc.allocator.env as any).deleted?.has(dId) ?? false).toBe(false);
    expect(env.getService(dId)).toBeDefined();
  });
});
