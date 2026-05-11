/**
 * Step-by-step PVM comparison: Jammy vs @typeberry/lib reference.
 * Handles host calls by dispatching on our side and syncing both PVMs.
 * Usage: bun run src/__tests__/fuzzer/pvmStepCompare.ts [trace_path] [max_steps]
 */
import * as fs from 'fs';
// Uses the pvm-debugger submodule's copy — not a direct project dependency
import { pvm_interpreter as pvm } from "../../../external/pvm-debugger/node_modules/@typeberry/lib";
import { deserializeState } from '../../state/serialization/deserialize';
import { stateToBlockState } from '../../fuzzer/stateConvert';
import { hexStringToBytes } from '../../codecs/utils';
import { executeSingleStep } from '../../risc-pvm/interpreter/executeSingleStep';
import { ExitReasonType, InterpreterState } from '../../risc-pvm/interpreter/types';
import { deblob } from '../../risc-pvm/interpreter/deblob';
import { parseProgramContainer } from '../../risc-pvm/interpreter/initializer/parseProgamContainer';
import { bitmaskToBoolean } from '../../risc-pvm/interpreter/utils/bitmask';
import { createPageTable, mapPages, IO_BASE, IO_SIZE } from '../../risc-pvm/interpreter/memory';
import { ARGS_BASE, STACK_SIZE, ZI, ZP, ZZ } from '../../risc-pvm/interpreter/host/consts';
import { initRegisters } from '../../risc-pvm/interpreter/initializer/initRegisters';
import { dispatchHostCall } from '../../risc-pvm/interpreter/host/hostCallHandlers';
import { makeHostEnv } from '../../risc-pvm/interpreter/host/hostEnvInterface';
import { buildFetchConfigVector } from '../../risc-pvm/interpreter/host/helpers';
import { blake2b } from '@noble/hashes/blake2b';

const TRACE = process.argv[2] || 'external/jam-conformance/fuzz-reports/0.7.2/traces/1766243315_7092/00000037.json';
const MAX_STEPS = parseInt(process.argv[3] || '20000');

const S_STATUS = { OK: 255, HALT: 0, PANIC: 1, FAULT: 2, HOST: 3, OOG: 4 } as const;
const MASK64 = 0xFFFFFFFFFFFFFFFFn;

function readRegs(tb: any): bigint[] {
  const raw = tb.getRegisters();
  const regs: bigint[] = [];
  for (let i = 0; i < 13; i++) {
    let val = 0n;
    for (let j = 0; j < 8; j++) val |= BigInt(raw[i * 8 + j]) << BigInt(j * 8);
    regs.push(val);
  }
  return regs;
}

function writeRegs(tb: any, regs: bigint[]): void {
  const raw = new Uint8Array(13 * 8);
  for (let i = 0; i < 13; i++) {
    const val = regs[i] & MASK64;
    for (let j = 0; j < 8; j++) raw[i * 8 + j] = Number((val >> BigInt(j * 8)) & 0xFFn);
  }
  tb.setRegisters(raw);
}

function initOurPvm(rawBlob: Uint8Array, gas: bigint, entryPoint: number): InterpreterState {
  let blob = rawBlob;
  let parts: ReturnType<typeof parseProgramContainer> = null;
  const rawParts = (() => { try { return parseProgramContainer(blob); } catch { return null; } })();

  if (!rawParts) {
    const firstByte = blob[0];
    if (firstByte > 10 && firstByte < 200 && blob.length > firstByte + 1) {
      const possibleMeta = blob.slice(0, Math.min(firstByte + 1, 50));
      const metaStr = String.fromCharCode(...Array.from(possibleMeta).filter(b => b >= 0x20 && b <= 0x7e));
      if (metaStr.includes("jam") || metaStr.includes("test") || metaStr.includes("service")) {
        blob = rawBlob.slice(firstByte + 1);
      }
    }
  }
  parts = rawParts ?? (() => { try { return parseProgramContainer(blob); } catch { return null; } })();
  const innerBlob = parts?.code ?? blob;

  const { jumpEntryLength, jumpEntries, instructionData, opcodeBitmask } = deblob(innerBlob);
  const opcodeBits = bitmaskToBoolean(opcodeBitmask, instructionData.length);
  const decodedJumpTable = jumpEntries.map((e: Uint8Array) => {
    let r = 0n;
    for (let i = 0; i < e.length; i++) r |= BigInt(e[i] ?? 0) << (8n * BigInt(i));
    return Number(r);
  });
  const basicBlockStarts = new Set<number>();
  for (let i = 0; i < opcodeBits.length; i++) if (opcodeBits[i]) basicBlockStarts.add(i);
  for (const t of decodedJumpTable) basicBlockStarts.add(t);

  if (parts) console.log(`Container: code=${parts.code.length}B ro=${parts.readOnly.length}B rw=${parts.readWrite.length}B stack=${parts.stackSizeBytes}B`);

  const MEM_SIZE = 1024 * 1024;
  const HEAP_START = 0x10000;
  const PAGES = MEM_SIZE / ZP;
  const pageTable = createPageTable(PAGES);
  mapPages(pageTable, IO_BASE >>> 12, (IO_BASE >>> 12) + (IO_SIZE >>> 12), { read: true, write: true });
  const codePages = (instructionData.length + ZP - 1) >>> 12;
  mapPages(pageTable, 0, codePages, { read: true, write: false });

  const mem = new Uint8Array(MEM_SIZE);
  let heapPointer = HEAP_START;
  if (parts) {
    const RO_BASE = ZZ;
    const RW_BASE = 2 * ZZ + ZZ * Math.ceil(parts.readOnly.length / ZZ);
    if (parts.readOnly.length > 0) mem.set(parts.readOnly, RO_BASE);
    if (parts.readWrite.length > 0) mem.set(parts.readWrite, RW_BASE);
    mapPages(pageTable, RO_BASE >>> 12, ((RO_BASE + parts.readOnly.length + ZP - 1) >>> 12), { read: true, write: false });
    const rwEnd = ((RW_BASE + parts.readWrite.length + ZP - 1) >>> 12);
    if (rwEnd > (RW_BASE >>> 12)) mapPages(pageTable, RW_BASE >>> 12, rwEnd, { read: true, write: true });
    heapPointer = RW_BASE + ZP * Math.ceil(parts.readWrite.length / ZP) + parts.reservePages * ZP;
  }

  const heapStartPage = HEAP_START >>> 12;
  const sbrkBoundaryPage = ((heapPointer + ZP - 1) >>> 12);
  if (sbrkBoundaryPage > heapStartPage) mapPages(pageTable, heapStartPage, sbrkBoundaryPage, { read: true, write: true });

  const stackSize = parts?.stackSizeBytes ?? STACK_SIZE;
  const stackStart = ((0xFFFFFFFF - 2 * ZZ - ZI - stackSize + 1) >>> 0);
  const stackTop = ((stackStart + stackSize) >>> 0);
  if (stackSize > 0) mapPages(pageTable, stackStart >>> 12, ((stackTop - 1) >>> 12) + 1, { read: true, write: true });
  mapPages(pageTable, ARGS_BASE >>> 12, ((ARGS_BASE + ZI - 1) >>> 12) + 1, { read: true, write: true });

  return {
    code: instructionData,
    opcodeMaskBits: opcodeBits,
    pc: entryPoint,
    gas,
    registers: initRegisters(0),
    memory: mem,
    exit: { type: ExitReasonType.Continue },
    context: {
      jumpTable: decodedJumpTable,
      jumpEntryLength,
      jumpEntries: decodedJumpTable,
      basicBlockStarts,
      heapStart: HEAP_START,
      heapPointer,
      heapEnd: MEM_SIZE,
      pageTable,
      argsBase: ARGS_BASE,
      argsBand: new Uint8Array(ZI),
      stackStart,
      stackBand: new Uint8Array(stackSize),
      stackTop,
      ioBuffer: new Uint8Array(IO_SIZE),
    },
  };
}

async function main() {
  console.log(`Trace: ${TRACE}`);
  const trace = JSON.parse(fs.readFileSync(TRACE, 'utf8'));
  const preKvs: [Uint8Array, Uint8Array][] = trace.pre_state.keyvals.map((kv: any) => [
    hexStringToBytes(kv.key), hexStringToBytes(kv.value),
  ]);
  const state = deserializeState(preKvs);
  const bs = stateToBlockState(state);

  // Find service 0 code blob
  const svc0 = (bs as any).accounts?.find((a: any) => a.id === 0);
  if (!svc0) { console.log('No service 0'); return; }
  const codeHash = svc0.data?.service?.code_hash;
  const preimageBlobs = svc0.data?.preimage_blobs ?? svc0.data?.preimages_blob ?? [];
  let serviceBlob: Uint8Array | null = null;
  for (const entry of preimageBlobs) {
    if (entry.blob && entry.blob.length > 100) {
      const blobHash = blake2b(entry.blob, { dkLen: 32 });
      if (codeHash && Buffer.from(blobHash).toString('hex') === Buffer.from(codeHash).toString('hex')) {
        serviceBlob = entry.blob;
        break;
      }
    }
  }
  if (!serviceBlob) { console.log('No blob found'); return; }
  console.log(`Blob: ${serviceBlob.length}B`);

  const GAS = 10000000n;

  // Init ref PVM
  const refPvm = new pvm.DebuggerAdapter();
  refPvm.resetJAM(serviceBlob, 5, GAS, new Uint8Array(0), true);

  // Init our PVM
  let ourState = initOurPvm(serviceBlob, GAS, 5);

  // Create a minimal host env with just the config vector
  const env = makeHostEnv({ vectors: {} });

  let step = 0;
  let hostCallCount = 0;
  let diverged = false;

  while (step < MAX_STEPS) {
    const refStatus = refPvm.getStatus();
    const refPc = refPvm.getProgramCounter();
    const refGas = refPvm.getGasLeft();
    const refRegs = readRegs(refPvm);

    const ourPc = ourState.pc;
    const ourGas = ourState.gas;
    const ourRegs = ourState.registers;
    const ourExitType = ourState.exit?.type ?? 0;
    const ourStatus = ourExitType === ExitReasonType.Continue ? S_STATUS.OK
      : ourExitType === ExitReasonType.Halt ? S_STATUS.HALT
      : ourExitType === ExitReasonType.Panic ? S_STATUS.PANIC
      : ourExitType === ExitReasonType.PageFault ? S_STATUS.FAULT
      : ourExitType === ExitReasonType.HostCall ? S_STATUS.HOST
      : ourExitType === ExitReasonType.OutOfGas ? S_STATUS.OOG
      : -1;

    // Both hit host call
    if (refStatus === S_STATUS.HOST && ourStatus === S_STATUS.HOST) {
      hostCallCount++;
      const ecalliId = refPvm.getExitArg();
      const fetchSel = Number(ourRegs[10] & 0xFFFFFFFFn);

      if (hostCallCount <= 30) {
        console.log(`HC#${hostCallCount} step=${step}: ecalli=${ecalliId} fetchSel=${fetchSel} pc=${refPc}`);
      }

      // Step typeberry (it handles host calls internally with defaults)
      refPvm.nextStep();
      const refPostRegs = readRegs(refPvm);
      const refPostPc = refPvm.getProgramCounter();
      const refPostGas = refPvm.getGasLeft();
      const refPostStatus = refPvm.getStatus();

      // Dispatch host call on our PVM
      ourState = dispatchHostCall(ourState, env);

      // If our PVM exited from the host call, break
      if (ourState.exit?.type !== ExitReasonType.Continue) {
        console.log(`  Host call caused exit: type=${ourState.exit?.type} detail=${ourState.exit?.detail}`);
        // Check if ref also exited
        if (refPostStatus !== S_STATUS.OK) {
          console.log(`  Ref also not OK: status=${refPostStatus}`);
        } else {
          console.log(`  Ref continued (status=${refPostStatus}). Our exit is wrong.`);
          diverged = true;
        }
        break;
      }

      // Compare post-host-call state
      if (refPostPc !== ourState.pc || refPostGas !== ourState.gas) {
        console.log(`  HC DIVERGENCE: PC ref=${refPostPc} our=${ourState.pc} | Gas ref=${refPostGas} our=${ourState.gas}`);
        // Show register diffs
        for (let r = 0; r < 13; r++) {
          const rv = refPostRegs[r] & MASK64;
          const ov = ourState.registers[r] & MASK64;
          if (rv !== ov) console.log(`    r${r}: ref=0x${rv.toString(16)} our=0x${ov.toString(16)}`);
        }
        // Sync ref to our state and continue (to find instruction-level divergence later)
        writeRegs(refPvm, ourState.registers);
        refPvm.setNextProgramCounter(ourState.pc);
        refPvm.setGasLeft(ourState.gas);
      } else {
        // PC and gas match, check registers
        let regMatch = true;
        for (let r = 0; r < 13; r++) {
          const rv = refPostRegs[r] & MASK64;
          const ov = ourState.registers[r] & MASK64;
          if (rv !== ov) {
            if (regMatch) console.log(`  HC reg diffs (PC/gas match):`);
            regMatch = false;
            console.log(`    r${r}: ref=0x${rv.toString(16)} our=0x${ov.toString(16)}`);
          }
        }
        if (!regMatch) {
          // Sync ref to our state
          writeRegs(refPvm, ourState.registers);
        }
      }

      step++;
      continue;
    }

    // Either PVM exited (non-host)
    if (refStatus !== S_STATUS.OK || ourStatus !== S_STATUS.OK) {
      if (refStatus !== ourStatus) {
        console.log(`\n*** EXIT DIVERGENCE at step ${step}:`);
        console.log(`  Ref: status=${refStatus} pc=${refPc} gas=${refGas}`);
        console.log(`  Our: status=${ourStatus} pc=${ourPc} gas=${ourGas} detail=${ourState.exit?.detail}`);
        diverged = true;
      } else {
        console.log(`\nBoth exited: status=${refStatus} step=${step} ref_pc=${refPc} our_pc=${ourPc} gas_diff=${refGas - ourGas}`);
      }
      break;
    }

    // Compare PC and gas
    if (refPc !== ourPc || refGas !== ourGas) {
      console.log(`\n*** DIVERGENCE at step ${step}:`);
      console.log(`  PC:  ref=${refPc} our=${ourPc}`);
      console.log(`  Gas: ref=${refGas} our=${ourGas}`);
      for (let r = 0; r < 13; r++) {
        const rv = refRegs[r] & MASK64;
        const ov = ourRegs[r] & MASK64;
        if (rv !== ov) console.log(`  r${r}: ref=0x${rv.toString(16)} our=0x${ov.toString(16)}`);
      }
      diverged = true;
      break;
    }

    // Compare registers
    for (let r = 0; r < 13; r++) {
      const rv = refRegs[r] & MASK64;
      const ov = ourRegs[r] & MASK64;
      if (rv !== ov) {
        if (!diverged) {
          console.log(`\n*** REGISTER DIVERGENCE at step ${step} (pc=${refPc}):`);
          diverged = true;
        }
        console.log(`  r${r}: ref=0x${rv.toString(16)} our=0x${ov.toString(16)}`);
      }
    }
    if (diverged) break;

    if (step % 1000 === 0) console.log(`Step ${step}: pc=${refPc} gas=${refGas} hc=${hostCallCount} ✓`);

    refPvm.nextStep();
    ourState = executeSingleStep(ourState);
    step++;
  }

  if (!diverged && step >= MAX_STEPS) console.log(`\n✓ No divergence in ${MAX_STEPS} steps!`);
  console.log(`Total steps: ${step}, host calls: ${hostCallCount}`);
}

main().catch(console.error);
