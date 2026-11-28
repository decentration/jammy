import { computeBasicBlockStarts } from "./computeBasicBlockStarts";
import { GAS_PER_INSTRUCTION, GAS_HOST_CALL } from "./consts";
import { deblob } from "./deblob";
import { executeSingleStep } from "./executeSingleStep";
import { InterpreterState, ExitReasonType, ExitReason } from "./types";
import { bitmaskToBoolean } from "./utils/bitmask";
import { createPageTable, mapPages, Memory, IO_BASE, IO_SIZE } from "./memory";
import { dispatchHostCall } from "./host/hostCallHandlers";
import { HostEnvInterface, makeHostEnv } from "./host/hostEnvInterface";
import { HostDispatcher } from "./host/types";
import { Gas } from "../../types";
import { MapPlanEntry } from "./initializer/types";
import { ARGS_BASE, STACK_SIZE, STACK_START, STACK_TOP, ZI, ZP, ZZ } from "./host/consts";
import { parseProgramContainer } from "./initializer/parseProgamContainer";


export interface RunBlobOpts {
  memory?: Memory;

  memSize?: number; // total RAM bytes (default 1 MiB)
  heapStart?: number; // heap lower bound (default 0x10000)
  heapPointer?: number; // initial heap pointer from layoutMemory (GP A.42)
  heapEnd?: number; // heap upper bound (default == memSize)
  
  overrideHost?: HostDispatcher; // custom host dispatcher
  env?: HostEnvInterface; // host environment interface
  memInit?: Uint8Array;  // initial memory state 
  registers?: bigint[];
  mapPlan?: MapPlanEntry[]; // custom memory mapping plan
  strictVm?: boolean; // default true
  args?: Uint8Array; // input arguments to copy into args band
  stackSizeBytes?: number; // stack size from program container (default ZZ)
  entryPoint?: bigint; // Initial instruction counter (pc) for psiM (A.8 / A.44).
  skipContainerParsing?: boolean;   // If true, skip parseProgramContainer — blob is already the inner PVM format
  initOnly?: boolean; // If true, return initial state without running the execution loop
}

const ExitReasonTypeName = [
  "Continue", "Halt", "Panic", "OutOfGas", "PageFault", "HostCall",
] as const;


function stringifyExit(e?: ExitReason): string {
  if (!e) return "undefined";
  const t = ExitReasonTypeName[e.type] ?? String(e.type);
  const d = e.detail !== undefined ? ` detail=${String(e.detail)}` : "";
  const id = e.id !== undefined ? ` id=${e.id.toString()}` : "";
  return `${t}${d}${id}`;
}

export function runBlob(blob: Uint8Array, initialGas: Gas, opts: RunBlobOpts = {}) {
  const strictVm = opts.strictVm ?? true;

  let workingBlob = blob;
  const firstByte = blob[0];
  let parts: ReturnType<typeof parseProgramContainer> = null;

  let innerBlob: Uint8Array;

  if (opts.skipContainerParsing) {
    // Blob is already the inner PVM format — do not re-parse
    innerBlob = blob;
  } else {
    // Try parsing as A.38 program container first on the RAW blob
    // If the raw blob is already a valid container, do NOT strip any metadata
    const rawParts = (() => { try { return parseProgramContainer(blob); } catch { return null; } })();

    if (!rawParts) {
      // Only try metadata stripping if raw blob is NOT a valid A.38 container
      if (firstByte > 10 && firstByte < 200 && blob.length > firstByte + 1) {
        const possibleMeta = blob.slice(0, Math.min(firstByte + 1, 50));
        const metaStr = String.fromCharCode(...Array.from(possibleMeta).filter(b => b >= 0x20 && b <= 0x7e));
        const hasServiceName = metaStr.includes("jam") || metaStr.includes("test") || metaStr.includes("service");
        if (hasServiceName) {
          workingBlob = blob.slice(firstByte + 1);
        }
      }
    }

    // Try parsing as A.38 program container
    // If succeed use the extracted code; otherwise treat as raw blob
    parts = rawParts ?? (() => { try { return parseProgramContainer(workingBlob); } catch { return null; } })();
    if (!parts && workingBlob !== blob) {
      // Metadata was stripped but parse still failed — debug
      console.log(`[runBlob] WARN: container parse failed after metadata strip (stripped ${blob.length - workingBlob.length}B, remaining ${workingBlob.length}B, first4=[${Array.from(workingBlob.slice(0, 4)).map(b => '0x' + b.toString(16)).join(',')}])`);
    }
    innerBlob = parts?.code ?? workingBlob;
  }

  const { jumpTable, jumpEntryLength, jumpEntries, instructionData, opcodeBitmask } = deblob(innerBlob);

  if (process.env.JAM_DEBUG_JT === "1") {
    console.log(`[deblob] jumpTable(len=${jumpTable?.length}) first20=${JSON.stringify((jumpTable ?? []).slice(0, 20))} jumpEntryLength=${jumpEntryLength}`);
    try {
      const { decodeInstruction } = require("./instructions/decodeInstruction");
      const { Opcodes } = require("./instructions/opcodes");
      const obits = bitmaskToBoolean(opcodeBitmask, instructionData.length);
      let pc = 0;
      for (let n = 0; n < 14 && pc < instructionData.length; n++) {
        const ins = decodeInstruction(instructionData, pc, obits);
        console.log(`[deblob] pc=${pc} op=${ins.opcode}(${Opcodes[ins.opcode]}) operands=[${ins.operands}] len=${ins.length}`);
        pc += ins.length ?? 1;
      }
    } catch (e: any) { console.log(`[deblob] decode err ${e.message}`); }
  }


  const env = opts.env ?? makeHostEnv();
  // Ensure ioBuffer is initialized
  if (!env.ioBuffer || env.ioBuffer.length !== IO_SIZE) {
    env.ioBuffer = new Uint8Array(IO_SIZE);
  }
  // Conformance hack: seed IO scratch for tiny accumulate vectors (can be disabled with JAM_CONFORMANCE_HACK=0)
 

  const host: HostDispatcher = opts.overrideHost ?? dispatchHostCall;
  const opcodeBits = bitmaskToBoolean(opcodeBitmask, instructionData.length);

  const MEM_SIZE = opts.memSize ?? 1024 * 1024;  // 1 MiB default
  const HEAP_START = opts.heapStart ?? 0x10000;      // 64 KiB offset
  const HEAP_END = opts.heapEnd ?? MEM_SIZE;     // top of RAM (may be smaller than memSize)
  // Page-table
  const PAGES = MEM_SIZE / ZP;

  const pageTable = createPageTable(PAGES);
  const IO_BASE_PAGE = IO_BASE >>> 12;             // 0xFEFE0 for 4KiB pages
  const IO_PAGE_COUNT = IO_SIZE >>> 12;            // 0x00020000 >> 12 = 32 pages
  mapPages(pageTable, IO_BASE_PAGE, IO_BASE_PAGE + IO_PAGE_COUNT, {
    read: true,
    write: true,
  });
  // program bytes (instructionData)

  const heapStartPage = HEAP_START >>> 12;
  // Only map pages up to heapPointer (sbrk boundary), NOT heapEnd.
  // GP A.7 + instruction 101 (sbrk): pages beyond the initial heap pointer are
  // inaccessible until sbrk makes them writable. Pre-mapping the full heap
  // would let accesses beyond the sbrk boundary succeed instead of page-faulting.
  const HEAP_PTR = Number(opts.heapPointer ?? HEAP_START);
  const sbrkBoundaryPage = ((HEAP_PTR + ZP - 1) >>> 12);  // page-aligned ceiling of heapPointer

  if (opts.mapPlan?.length) {
    for (const { from, to, read, write } of opts.mapPlan) {
      mapPages(pageTable, from, to, { read, write });
    }
    // Heap pages up to sbrk boundary only — pages beyond are allocated by sbrk  
    if (sbrkBoundaryPage > heapStartPage) {
      mapPages(pageTable, heapStartPage, sbrkBoundaryPage, { read: true, write: true });
    }
  } else {
    const codePages = (instructionData.length + ZP - 1) >>> 12;
    mapPages(pageTable, 0, codePages, { read: true, write: false });

    // For non-SPI programs (no mapPlan), still restrict to sbrk boundary
    if (sbrkBoundaryPage > heapStartPage) {
      mapPages(pageTable, heapStartPage, sbrkBoundaryPage, { read: true, write: true });
    }
  }

  if (process.env.JAM_DEBUG_PAGETABLE0 === "1") {
    const codePages = (instructionData.length + ZP - 1) >>> 12;
    console.log("[runBlob] pageTable[0] after mapping =", pageTable[0], "codePages=", codePages, "heapStartPage=", heapStartPage);
  }

  // --- HIGH BANDS (args + stack) -------------------------------------------
  // Calculate stack bounds based on program's stackSizeBytes (A.42 stack layout)
  // Go reference: stack_address := uint32(0xFFFFFFFF) - 2*Z_Z - Z_I - p_s + 1
  //               stack_address_end := stack_address + p_s
  const programStackSize = Number(opts.stackSizeBytes ?? parts?.stackSizeBytes ?? STACK_SIZE);

  // GP A.42: stack_address = 2^32 - 1 - 2*ZZ - ZI - stackSize + 1
  const actualStackStart = ((0xFFFFFFFF - 2 * ZZ - ZI - programStackSize + 1) >>> 0);
  const actualStackTop = ((actualStackStart + programStackSize) >>> 0);

  // Map stack pages
  const stackPStart = actualStackStart >>> 12;
  const stackPEnd = (actualStackTop - 1) >>> 12;   // last page touched
  if (programStackSize > 0) {
    mapPages(pageTable, stackPStart, stackPEnd + 1, { read: true, write: true });
  }

  const argsLen = ZI;                       // spec A.7 input zone
  const argsPStart = ARGS_BASE >>> 12;
  const argsPEnd = (ARGS_BASE + argsLen - 1) >>> 12;
  // Args zone must be read-write for services that use it as scratch space
  mapPages(pageTable, argsPStart, argsPEnd + 1, { read: true, write: true });

  // Debug assist (OFF by default): seed a stack slot with an IO pointer to avoid low-mem reads
  // from zeroed stack words. This changes execution, so it is gated behind JAM_DEBUG_SEED_STACK=1.
  let debugSeedStack: { off: number; bytes: Uint8Array } | null = null;



  // Decode jump table entries as little-endian integers
  const decodedJumpTable: number[] = jumpEntries.map((entry: Uint8Array) => decodeEntry(entry));

  // Compute a conservative set of valid jump/branch destinations: all opcode boundaries.
  // This avoids rejecting valid control-flow targets due to an incomplete basic-block analysis.
  const basicBlockStarts = new Set<number>();
  for (let i = 0; i < opcodeBits.length; i++) {
    if (opcodeBits[i]) basicBlockStarts.add(i);
  }
  // Ensure all jump table entries are included (Φ ⊆ B).
  for (const target of decodedJumpTable) basicBlockStarts.add(target);


  const initialRegisters = opts.registers ?? Array(13).fill(0n);
  // Entry point is a DIRECT BYTE OFFSET in code, not a jump table index!
  let initialPc = 0;
  if (opts.entryPoint !== undefined) {
    initialPc = Number(opts.entryPoint);
  }
  if (!Number.isSafeInteger(initialPc) || initialPc < 0) {
    throw new Error(`Invalid entryPoint/pc: ${String(opts.entryPoint)}`);
  }


  let state: InterpreterState = {
    code: instructionData,
    opcodeMaskBits: opcodeBits,
    pc: initialPc,
    gas: initialGas,
    registers: initialRegisters,
    memory: (() => {
      // Initialize memory
      let mem: Uint8Array;
      if (opts.memInit) {
        if (opts.memInit instanceof Uint8Array) {
          mem = new Uint8Array(opts.memInit);
        } else {
          // Polyfill may have converted Uint8Array to plain object — recover
          const len = opts.memInit.length ?? MEM_SIZE;
          mem = new Uint8Array(len);
          for (let i = 0; i < len; i++) mem[i] = Number(opts.memInit[i] ?? 0);
        }
      } else {
        mem = new Uint8Array(MEM_SIZE);
      }

      // Copy A.38 data segments to memory per GP (A.40-A.41)
      // Without this, the RW data at 0x30000 is zero and causes infinite loops
      if (parts) {
        const RO_BASE = ZZ;        // GP A.40: read-only data at address ZZ
        const RW_BASE = 2 * ZZ + ZZ * Math.ceil(parts.readOnly.length / ZZ);  // GP A.41: 2*ZZ + Z(|o|)

        const ro = parts.readOnly instanceof Uint8Array ? parts.readOnly : new Uint8Array(parts.readOnly);
        const rw = parts.readWrite instanceof Uint8Array ? parts.readWrite : new Uint8Array(parts.readWrite);
        if (ro.length > 0) {
          mem.set(ro, RO_BASE);
        }
        if (rw.length > 0) {
          mem.set(rw, RW_BASE);
        }
      }

      return mem;
    })(),
    exit: { type: ExitReasonType.Continue },
    context: {
      jumpTable: decodedJumpTable,
      jumpEntryLength,
      jumpEntries: jumpEntries.map((entry: Uint8Array) => decodeEntry(entry)),
      basicBlockStarts,

      heapStart: HEAP_START,
      // heapPointer per GP A.42
      // Use opts.heapPointer if passed (from layoutMemory), otherwise compute from parts
      heapPointer: opts.heapPointer ?? (() => {
        if (parts) {
          const RW_BASE = 2 * ZZ + ZZ * Math.ceil(parts.readOnly.length / ZZ); // GP A.41
          const rwLen = parts.readWrite.length;
          const reservePages = Number(parts.reservePages);
          // P(rwLen) = ZP * ceil(rwLen/ZP) - rounds rwLen up to page boundary
          const P_rwLen = ZP * Math.ceil(rwLen / ZP);
          // heapPointer = RW_BASE + P(rwLen) + reservePages * ZP
          const heapPtr = RW_BASE + P_rwLen + reservePages * ZP;
          return heapPtr;
        }
        return HEAP_START;  // Fallback for programs without A.38 container
      })(),
      heapEnd: HEAP_END,
      pageTable: pageTable,

      argsBase: ARGS_BASE,
      argsBand: (() => {
        // Initialize args band and copy actual args data if provided
        // GP B.4: args are placed at ARGS_BASE + 0x10000 = 0xfeff0000
        // The argsBand starts at ARGS_BASE (0xfefe0000), so we copy to offset 0x10000
        const band = new Uint8Array(argsLen);
        if (opts.args && opts.args.length > 0) {
          const args = opts.args instanceof Uint8Array ? opts.args : new Uint8Array(opts.args);
          const ARGS_OFFSET = 0x10000; // GP B.4, args at 0xfeff0000 = ARGS_BASE + 0x10000
          const copyLen = Math.min(args.length, argsLen - ARGS_OFFSET);
          band.set(args.subarray(0, copyLen), ARGS_OFFSET);
        }
        return band;
      })(),

      stackStart: actualStackStart,
      stackBand: new Uint8Array(programStackSize),
      stackTop: actualStackTop,
      ioBuffer: env.ioBuffer,
      sparsePages: new Map<number, Uint8Array>(), // Sparse page storage for high addresses
    },
  };



  if (debugSeedStack && state.context?.stackBand) {
    const { off, bytes } = debugSeedStack;
    state.context.stackBand.set(bytes, off);
  }

  if (STACK_TOP <= STACK_START) {
    console.warn("[runBlob] STACK_TOP <= STACK_START; stackBand disabled");
  }
  if (argsLen <= 0) {
    console.warn("[runBlob] argsLen <= 0; argsBand disabled");
  }


  // Return initial state without running the loop (for step-by-step comparison tools)
  if (opts.initOnly) return state;

  // PVM execution loop — GP A.9
  // Page faults on heap/data pages are resolved by mapping the page and retrying.
  // This implements the F mutator from GP B.12 for accumulate invocations.
  const handlePageFault = (): boolean => {
    if (state.exit?.type !== ExitReasonType.PageFault || state.exit.detail === undefined) return false;
    const faultPage = Number(state.exit.detail);
    const faultAddr = faultPage * ZP;
    const IO_PAGE_START = IO_BASE >>> 12;
    const IO_PAGE_END = (IO_BASE + IO_SIZE - 1) >>> 12;
    if (faultPage >= IO_PAGE_START && faultPage <= IO_PAGE_END) return false; // IO faults not auto-mapped
    if (faultAddr < ZZ) return false; // GP A.7: the init guard zone (0..ZZ-1) is unmappable — hard fault
    if (faultAddr >= (state.context?.stackStart ?? 0xFEFDE000)) return false; // above stack
    const pt = state.context?.pageTable;
    if (!pt) return false;
    if (pt[faultPage]?.read) return false; // GP A.8: read-only page — a write is a genuine fault
    // Map the faulted page
    while (pt.length <= faultPage) pt.push(undefined as any);
    pt[faultPage] = { read: true, write: true };
    // Grow flat memory or use sparse pages
    const neededSize = (faultPage + 1) * ZP;
    if (neededSize > state.memory.length) {
      if (neededSize <= 64 * 1024 * 1024) {
        const grown = new Uint8Array(neededSize);
        grown.set(state.memory);
        state = { ...state, memory: grown };
      } else {
        const sp = (state.context as any).sparsePages as Map<number, Uint8Array>;
        if (!sp.has(faultPage)) sp.set(faultPage, new Uint8Array(ZP));
      }
    }
    state = { ...state, exit: { type: ExitReasonType.Continue } };
    return true;
  };

  const _PERF = process.env.JAM_PERF === "1";
  let _steps = 0;
  const _t0 = _PERF ? Date.now() : 0;
  while (state.exit?.type === ExitReasonType.Continue && state.gas > 0n) {
    if (_PERF) _steps++;
    state = executeSingleStep(state);

    if (state.exit?.type === ExitReasonType.HostCall) {
      state = host(state, env);
      if (state.exit?.type === ExitReasonType.Continue) continue;
      // Host call may have returned a page fault — try to resolve it.
      // The faulting attempt already charged BOTH the ecalli instruction base
      // (GAS_PER_INSTRUCTION, in executeSingleStep) AND the host-call base
      // (GAS_HOST_CALL, in dispatchHostCall) before faulting; on retry both are
      // charged again. These faults are our lazy-memory artifact (GP's memory is
      // materialized, so it never faults here and charges the call only once), so
      // refund both to charge the call exactly once — mirrors the instruction-fault
      // refund below. Keeps the GasHostCall (ΩG) remaining-gas value GP-exact, which
      // the fuzzy-service folds into its PRNG seed.
      if (handlePageFault()) {
        state = { ...state, gas: state.gas + GAS_PER_INSTRUCTION + GAS_HOST_CALL };
        continue;
      }
    }

    // Handle page faults from regular instructions
    if (state.exit?.type === ExitReasonType.PageFault) {
      if (handlePageFault()) {
        // The faulting instruction already had its base gas deducted; it re-executes
        // on retry and is charged again, so refund the base cost to charge it only once.
        state = { ...state, gas: state.gas + GAS_PER_INSTRUCTION };
        continue;
      }
      // Unmappable page faults break out of the loop
    }
  }
  if (_PERF) {
    const dt = Date.now() - _t0;
    console.log(`[perf] steps=${_steps} ms=${dt} rate=${dt > 0 ? Math.round(_steps / dt * 1000) : 0}/s exit=${ExitReasonType[state.exit?.type ?? 0]}`);
  }
  // If gas hit zero but exit never flipped, normalize to OutOfGas.
  if (state.gas === 0n && state.exit?.type === ExitReasonType.Continue) {
    state.exit = { type: ExitReasonType.OutOfGas };
  }
  if (process.env.JAM_DEBUG_PVM_EXIT === "1" || process.env.JAM_DEBUG_ACC === "1") {
    console.log(`[runBlob:exit] pc=${state.pc} gas=${state.gas} exit=${ExitReasonType[state.exit?.type ?? 0]}`);
  }
  if (strictVm) {
    const t = state.exit?.type;
    const d = state.exit?.detail;

    // GP: IO region at 0xFEFE0000, spanning 128KiB (32 × 4KiB pages)
    const IO_PAGE_START = IO_BASE >>> 12;                    // 0xFEFE0
    const IO_PAGE_END = (IO_BASE + IO_SIZE - 1) >>> 12;     // 0xFEFFF
    const isIoPageFault =
      t === ExitReasonType.PageFault &&
      d !== undefined && Number(d) >= IO_PAGE_START && Number(d) <= IO_PAGE_END;

    // Panic is always fatal.
    if (t === ExitReasonType.Panic) {
      const msg = `[PVM] Panic exit: ${stringifyExit(state.exit)} (pc=${state.pc})`;
      throw new Error(msg);
    }

    // For strictVm, everything except Halt and the IO PageFaults is considered an error.
    if (!isIoPageFault && t !== ExitReasonType.Halt) {
      const msg = `[PVM] Non-halt exit: ${stringifyExit(state.exit)} (pc=${state.pc})`;
      throw new Error(msg);
    }
  }


  return state;
}


function decodeEntry(entry: Uint8Array): number {
  // IMPORTANT: we must not use JS bitwise ops for shifting >= 32 bits (they truncate to 32-bit).
  // Jump-table entries are protocol integers that can be up to several bytes; decode using BigInt.
  let result = 0n;
  for (let i = 0; i < entry.length; i++) {
    result |= BigInt(entry[i] ?? 0) << (8n * BigInt(i)); // LE
  }
  return Number(result);
}
