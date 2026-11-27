import { skip } from "../utils/skip";
import { ExecutionHandler, ExitReasonType, InterpreterState } from "../types";
import { Opcodes } from "./opcodes";
import { branch } from "../utils/branch";
import { GAS_PER_INSTRUCTION, GAS_COST_JUMP, GAS_COST_JUMP_IND, GAS_HOST_CALL } from "../consts";
import { djump, ensureOpcodeBoundary } from "../utils/djump";
import { panic, readBytesVm, toLE, writeBytesVm } from "./helpers";

const DBG_STEP = process.env.JAM_DEBUG_STEP === "1";

// GP A.5: 32-bit operations sign-extend their result to 64 bits
const sext32 = (v: bigint): bigint => BigInt.asIntN(64, BigInt.asIntN(32, v));

let _watch32760StoreFirst = true;

export function nextPc(state: InterpreterState): number {

    const opBytes = skip(state.pc, state.opcodeMaskBits);
    // console.log("Next PC calculation:", {
    //   pc: state.pc,
    //   opBytes,
    //   nextPc: state.pc + 1 + opBytes,
    // });

    return state.pc + 1 + opBytes;
}


const signExtend = (x: number, bytes: number): number => {
    const bits = BigInt(bytes * 8);
    let v = BigInt(x) & ((1n << bits) - 1n);
    if (v & (1n << (bits - 1n))) v -= (1n << bits);
    return Number(v);
};


export const branchHandler = (
    condition: (registerValue: bigint, immediateValue: bigint) => boolean,
): ExecutionHandler => {
    // already charged in executeSingleStep
    // No additional gas charge needed
    const additionalGas = 0n;

    return (state, [rA, imm, offRaw]) => {
        // console.log("Branch Handler called with operands:", { rA, imm, offset });
        const bbs = state.context?.basicBlockStarts;
        if (!bbs) return panic(state);

        const regVal = state.registers[rA];
        const immVal = BigInt(imm);

        const baseNextPc = nextPc(state);
        // offRaw is already sign-extended by the decoder
        const off = Number(offRaw);
        const targetPc = state.pc + off;
        // const targetPc = state.pc + Number(offset);

        const shouldBranch = condition(regVal, immVal);
        if (DBG_STEP) {
            console.log(`[branch-imm] pc=${state.pc} op=${state.code[state.pc]} rA=${rA} reg=0x${regVal.toString(16)} imm=${immVal} off=${off} target=${targetPc} shouldBranch=${shouldBranch}`);
        }
        // console.log("Branch Handler:", { targetPc, shouldBranch, regVal, immVal, rA, offRaw });

        const { exitReason, pc } = branch(
            targetPc,
            shouldBranch,
            bbs,
            state.pc
        );

        return {
            ...state,
            pc: shouldBranch ? pc : baseNextPc,
            gas: state.gas - additionalGas,
            exit: { type: exitReason },
        };
    };
};


export const trapHandler: ExecutionHandler = (s) => ({
    ...s,
    // gas  : s.gas - GAS_PER_INSTRUCTION,
    exit: { type: ExitReasonType.Panic },
});

export const fallthroughHandler: ExecutionHandler = (s) => ({
    ...s,
    pc: s.pc + 1, // 1 byte instruction
    // gas  : s.gas - GAS_PER_INSTRUCTION,
    exit: { type: ExitReasonType.Continue }, // continue execution
});

export const ecalliHandler: ExecutionHandler = (s, [imm]) => {
    // ecalli is 3 bytes in SDK-generated code: 1 opcode + 2 byte immediate
    // Base instruction cost (1 gas) deducted in executeSingleStep
    // Additional host call gas (10 total per B.5) deducted in dispatchHostCall
    // 
    // IMPORTANT: We do NOT advance PC here - keep PC pointing at ecalli.
    // The ecalli instruction is counted as its own step, before the host call result
    // is applied.
    // PC will be advanced by 3 in dispatchHostCall after host call completes.
    return {
        ...s,
        // pc: s.pc,  // Keep PC at ecalli (unchanged)
        exit: { type: ExitReasonType.HostCall, id: BigInt(imm) },
    }
};

export const loadImm64Handler: ExecutionHandler = (s, [rA, imm]) => { // s is state, r
    const registers = s.registers.slice();
    registers[rA] = imm as bigint;
    return {
        ...s,
        registers,
        pc: s.pc + 10,
        // gas: s.gas - GAS_PER_INSTRUCTION,
        exit: { type: ExitReasonType.Continue }
    };
};


const storeImm =
    (bytes: 1 | 2 | 4 | 8): ExecutionHandler =>
        (state, [addr, val]) => {

            // 1. build little-endian byte buffer
            const data = toLE(BigInt(val), bytes);

            // 2. attempt the write (page-fault safe)
            const s1 = writeBytesVm(state, Number(addr), data);

            // 3. early exit if writeBytes inserted a PageFault
            if (s1.exit?.type === ExitReasonType.PageFault) return s1;

            return {
                ...s1,
                pc: nextPc(s1),
                // gas: s1.gas - GAS_PER_INSTRUCTION,
                exit: { type: ExitReasonType.Continue },
            };
        };

export const storeImmU8Handler = storeImm(1);
export const storeImmU16Handler = storeImm(2);
export const storeImmU32Handler = storeImm(4);
export const storeImmU64Handler = storeImm(8);



const jumpHandler: ExecutionHandler = (s, operands) => {
    // Operands from ONE_OFFSET decoder: [off, offsetBytes]
    // off is already sign-extended by the decoder
    const [off, offLen] = operands;

    if (process.env.JAM_DEBUG_VM === "1") {
        if (DBG_STEP) console.log(`[EXEC][jump] pc=${s.pc} off=${off} offLen=${offLen}`);
    }

    // Pass the already-signed offset to branchHandler
    return branchHandler(() => true)(s, [0, 0, off]);
};


const jumpIndHandler: ExecutionHandler = (s: InterpreterState, operands: (number | bigint)[]) => {
    const { basicBlockStarts: bbs, jumpTable } = s.context ?? {};
    const jt = jumpTable ?? [];
    if (!bbs) return panic(s); // 

    const [rA, immOffset] = operands; // operands[0]=register2 index, operands[1]=immediate offset
    // compute djump argument "a" as (wA + v) mod 2^32
    // djump will translate "a" through the jump table to the target basic-block PC
    const a = Number((s.registers[Number(rA)] + BigInt(immOffset)) & 0xFFFF_FFFFn);

    if (process.env.JAM_DEBUG_VM === "1") {
        console.log(
            `[jump_ind] pc=${s.pc} op=${s.code[s.pc]} rA=${rA} immOffset=${immOffset} val=0x${s.registers[Number(rA)].toString(16)} a=${a}`
        );
    }

    const { exitReason, pc } = djump(a, jt, bbs);

    return {
        ...s,
        pc,
        // djump: base cost of 1 already charged in executeSingleStep
        exit: { type: exitReason },
    };
};

// 51
const loadImmHandler: ExecutionHandler = (state, [rA, imm]) => {
    const registers = state.registers.slice();
    registers[rA] = BigInt(imm);
    if (process.env.JAM_DEBUG_VM === "1") {
        if (DBG_STEP) console.log(`[loadImm] rA=${rA} imm=0x${BigInt(imm).toString(16)} (${imm})`);
    }
    return {
        ...state,
        registers,
        pc: nextPc(state),
        // gas: state.gas - 1n,
        exit: { type: ExitReasonType.Continue },
    };
};



const load =
    (bytes: 1 | 2 | 4 | 8, signed: boolean): ExecutionHandler =>
        (s, [rA, imm]) => {
            const addr = Number(imm);

            // 1. read bytes from memory
            const { bytes: data, state: s1 } = readBytesVm(s, addr, bytes);
            if (!data) return s1;

            // 2. assemble the value from bytes
            let v = 0n;
            for (let i = 0; i < bytes; i++) v |= BigInt(data[i]) << (8n * BigInt(i));
            if (signed) v = BigInt.asIntN(bytes * 8, v);

            if (process.env.JAM_DEBUG_VM === "1") {
                if (DBG_STEP) console.log("Load handler:", { rA, imm, addr, bytes, v, signed });
            }

            // 3. write back to rA
            const regs = s1.registers.slice();
            regs[rA] = v;

            return {
                ...s1,
                registers: regs,
                pc: nextPc(s1),
                // gas: s1.gas - GAS_PER_INSTRUCTION,
                exit: { type: ExitReasonType.Continue },
            };
        };

export const loadU8Handler = load(1, false);   // 52
export const loadI8Handler = load(1, true);   // 53
export const loadU16Handler = load(2, false);   // 54
export const loadI16Handler = load(2, true);   // 55
export const loadU32Handler = load(4, false);   // 56
export const loadI32Handler = load(4, true);   // 57
export const loadU64Handler = load(8, false);   // 58

// factory function for store handlers
const store = (bytes: 1 | 2 | 4 | 8): ExecutionHandler =>
    (s, [rA, imm]) => {
        const a = Number(imm);
        // if (a < 0 || a + (bytes - 1) >= s.memory.length) return panic(s);

        // const mem = s.memory.slice();
        const val = s.registers[rA];

        const data = toLE(val, bytes);
        const s1 = writeBytesVm(s, a, data);
        if (process.env.JAM_DEBUG_VM === "1") {
            if (DBG_STEP) console.log("Store handler:", { rA, imm, a, bytes, val, data });
        }
        if (s1.exit?.type === ExitReasonType.PageFault) return s1;
        if (process.env.JAM_DEBUG_VM === "1") {
            console.log("Store handler after writeBytes:", s1);
        }

        return {
            ...s1,
            pc: nextPc(s1),
            // gas: s1.gas - GAS_PER_INSTRUCTION,
            exit: { type: ExitReasonType.Continue },
        };
    };

// 59 - 62

// what store does is gets rA which is the register index at the 
const storeU8Handler = store(1);
const storeU16Handler = store(2);
const storeU32Handler = store(4);
const storeU64Handler = store(8);


const storeImmInd = (bytes: 1 | 2 | 4 | 8): ExecutionHandler =>
    (s, [rA, immX, immY]) => {
        if (process.env.JAM_DEBUG_VM === "1") {
            if (DBG_STEP) console.log("StoreImmInd operands:", { rA, immX, immY, bytes });
        }

        // Debug step 12 (PC=18943)
        if (s.pc === 18943) {
            console.log(`[DEBUG PC=18943] storeImmInd: rA=${rA}, immX=${immX}, immY=${immY}, bytes=${bytes}`);
            console.log(`[DEBUG PC=18943] r[${rA}]=0x${s.registers[rA].toString(16)}, r7=0x${s.registers[7].toString(16)}`);
        }
        // Debug PC=21689 (writes to 0x32788)
        if (s.pc === 21689) {
            const base = Number(s.registers[rA]);
            const addr = base + Number(immX);
            console.log(`[DEBUG PC=21689] storeImmInd: rA=${rA}, immX=0x${Number(immX).toString(16)}, immY=0x${Number(immY).toString(16)}`);
            console.log(`[DEBUG PC=21689] r[${rA}]=0x${s.registers[rA].toString(16)}, addr=0x${addr.toString(16)}`);
        }

        // console.log("StoreImmInd readBytes result:", reading);
        const base = Number(s.registers[rA]);
        const addr = base + Number(immX);

        // removed special case that silently skipped stores to addr < 0x10000.
        // All stores go through writeBytesVm consistently now


        const data = toLE(BigInt(immY), bytes);
        if (process.env.JAM_DEBUG_VM === "1") {
            console.log("StoreImmInd data to write:", { data, addr, base });
        }
        const s1 = writeBytesVm(s, addr, data);
        if (s1.exit?.type === ExitReasonType.PageFault) return s1;   // propagate


        return {
            ...s1,
            pc: nextPc(s1),
            // gas: s1.gas - GAS_PER_INSTRUCTION,
            exit: { type: ExitReasonType.Continue },
        };
    };

const storeImmIndU8Handler = storeImmInd(1);   // 70
const storeImmIndU16Handler = storeImmInd(2);   // 71
const storeImmIndU32Handler = storeImmInd(4);   // 72
const storeImmIndU64Handler = storeImmInd(8);   // 73

// A.5.8
// opcode 80: unconditional jump with immediate load
export const loadImmJumpHandler: ExecutionHandler = (state, [rA, immX, offRaw]) => {
    // 1) rA ← immX (masked to 28..32 bits as per our ISA convention)
    const registers = state.registers.slice();
    registers[Number(rA)] = (BigInt(immX) & 0xFFFF_FFFFn);

    // 2) Jump by the signed relative offset decoded by decodeInstruction (A.26)
    // offRaw is already sign-extended to a JS number by the decoder
    const target = Number(state.pc) + Number(offRaw);
    const pcOK = ensureOpcodeBoundary(state, target);

    return {
        ...state,
        registers,
        pc: pcOK,
        // gas: state.gas - GAS_PER_INSTRUCTION,
        exit: { type: ExitReasonType.Continue },
    };
};


// Branch handlers for conditional branches
// For equality/inequality, compare as signed 64-bit to handle NONE (-1) consistently.
const branchEqImmHandler = branchHandler((reg, imm) => BigInt.asIntN(64, reg) === BigInt.asIntN(64, imm)); // 81
const branchNeImmHandler = branchHandler((reg, imm) => BigInt.asIntN(64, reg) !== BigInt.asIntN(64, imm)); // 82
const branchLtUImmHandler = branchHandler((reg, imm) => BigInt.asUintN(64, reg) < BigInt.asUintN(64, imm));   // 83
const branchLeUImmHandler = branchHandler((reg, imm) => BigInt.asUintN(64, reg) <= BigInt.asUintN(64, imm)); // 84
const branchGeUImmHandler = branchHandler((reg, imm) => BigInt.asUintN(64, reg) >= BigInt.asUintN(64, imm)); // 85
const branchGtUImmHandler = branchHandler((reg, imm) => BigInt.asUintN(64, reg) > BigInt.asUintN(64, imm)); // 86

// Signed comparison — proper 64-bit sign extension
const toSigned64 = (value: bigint) => BigInt.asIntN(64, value);

const branchLtSImmHandler = branchHandler((reg, imm) => toSigned64(reg) < toSigned64(imm)); // 87
const branchLeSImmHandler = branchHandler((reg, imm) => toSigned64(reg) <= toSigned64(imm)); // 88
const branchGeSImmHandler = branchHandler((reg, imm) => toSigned64(reg) >= toSigned64(imm)); // 89  
const branchGtSImmHandler = branchHandler((reg, imm) => toSigned64(reg) > toSigned64(imm)); // 90

// A.5.9 

//101 -> Set Break
const sbrkHandler: ExecutionHandler = (state, [rD, rA]) => {
    const requestedSize = Number(state.registers[rA]);
    if (process.env.JAM_WATCH_SBRK === "1") {
        const heapPointer0 = state.context?.heapPointer ?? 0;
        const heapEnd0 = state.context?.heapEnd ?? state.memory.length;
        console.log(`[SBRK] pc=${state.pc} size=${requestedSize} (0x${requestedSize.toString(16)}) heapPtr=0x${heapPointer0.toString(16)} heapEnd=0x${heapEnd0.toString(16)} memLen=0x${state.memory.length.toString(16)}`);
    }

    if (requestedSize < 0) {
        return { ...state, exit: { type: ExitReasonType.Panic, detail: "sbrk negative" } };
    }

    const heapStart = state.context?.heapStart ?? 0;
    const heapPointer = state.context?.heapPointer ?? heapStart;
    // GP A.8: heap can grow up to the stack region. The upper limit is the stack start address,
    // NOT the memory array size (context.heapEnd is initialised to memSize, which is just the
    // initial RAM image size and far smaller than the addressable heap). The memory array grows
    // on demand (capped at 256 MiB practical limit).
    const stackStart = state.context?.stackStart ?? 0xFEFDE000;
    // GP A.8: the heap may grow all the way up to the stack region. Do NOT cap at memSize
    // (context.heapEnd, which is only the initial RAM image size).
    const heapEnd = stackStart;
    // Beyond this size we don't materialise a flat memory array; heap pages above it are
    // served lazily by the sparse-page / page-fault path. Keeps huge heaps from OOMing.
    const FLAT_HEAP_CAP = 64 * 1024 * 1024; // 64 MiB

    const newHeapPointer = heapPointer + requestedSize;

    if (newHeapPointer > heapEnd) {
        // GP A.8: sbrk past the addressable heap region traps.
        return { ...state, exit: { type: ExitReasonType.Panic, detail: "heap overflow" } };
    }

    // Dynamically grow the flat memory array, but only up to FLAT_HEAP_CAP. Above that,
    // access is handled by sparse pages (helpers + runBlob page-fault handler).
    let memory = state.memory;
    if (newHeapPointer > memory.length && memory.length < FLAT_HEAP_CAP) {
        const target = Math.min(newHeapPointer, FLAT_HEAP_CAP);
        const newSize = Math.min(
            Math.max(memory.length * 2, ((target + 0xFFF) & ~0xFFF)), // page-aligned
            FLAT_HEAP_CAP
        );
        const grown = new Uint8Array(newSize);
        grown.set(memory);
        memory = grown;
    }

    // Mark pages read/write in the pageTable, but only within the flat region — pages above
    // FLAT_HEAP_CAP are auto-mapped on first access by the page-fault handler.
    const PAGE_SIZE = 4096;
    const pageTable = state.context?.pageTable;
    if (pageTable && requestedSize > 0) {
        const oldPageEnd = Math.ceil(heapPointer / PAGE_SIZE);
        const newPageEnd = Math.min(Math.ceil(newHeapPointer / PAGE_SIZE), Math.ceil(FLAT_HEAP_CAP / PAGE_SIZE));
        while (pageTable.length <= newPageEnd) {
            pageTable.push(undefined as any);
        }
        for (let p = oldPageEnd; p < newPageEnd; p++) {
            pageTable[p] = { read: true, write: true };
        }
    }

    const registers = state.registers.slice();
    registers[rD] = BigInt(heapPointer);

    return {
        ...state,
        registers,
        memory,
        pc: nextPc(state),
        context: {
            ...state.context!,
            heapPointer: newHeapPointer,
        },
        exit: { type: ExitReasonType.Continue },
    };
};

// Factory for simple two-register handlers
// two register op takes in a function and returns an ExecutionHandler, and internally processes a bigtint, returns a bigint and stores in registers
const twoRegisterOp = (fn: (a: bigint) => bigint): ExecutionHandler =>  // fn takes a single bigint and returns a bigint

    (s, [rD, rA]) => {
        const registers = s.registers.slice();
        const srcVal = registers[rA];
        const result = fn(srcVal);
        registers[rD] = result;
        if (process.env.JAM_DEBUG_VM === "1") {
            if (DBG_STEP) console.log(`[twoRegOp] rD=${rD} rA=${rA} src=0x${srcVal.toString(16)} result=0x${result.toString(16)}`);
        }

        return {
            ...s,
            registers,
            pc: nextPc(s),
            // gas: s.gas - GAS_PER_INSTRUCTION,
            exit: { type: ExitReasonType.Continue },
        };
    };


const moveRegHandler = twoRegisterOp((a) => a); // 100
const countSetBits64Handler = twoRegisterOp((a) => BigInt(a.toString(2).replace(/0/g, '').length)); // 102
const countSetBits32Handler = twoRegisterOp((a) => BigInt((a & 0xFFFFFFFFn).toString(2).replace(/0/g, '').length)); // 103
const leadingZeroBits64Handler = twoRegisterOp((a) => BigInt(64 - a.toString(2).length)); // 104
const leadingZeroBits32Handler = twoRegisterOp((a) => BigInt(32 - (a & 0xFFFFFFFFn).toString(2).length)); // 105

const trailingZeroBits64Handler = twoRegisterOp((a) => {
    const bits = a.toString(2);
    return BigInt(bits.length - bits.replace(/0+$/, '').length);
}); // 106

const trailingZeroBits32Handler = twoRegisterOp((a) => {
    const bits = (a & 0xFFFFFFFFn).toString(2);
    return BigInt(bits.length - bits.replace(/0+$/, '').length);
}); // 107

const signExtend8Handler = twoRegisterOp((a) => BigInt.asIntN(8, a)); // 108
const signExtend16Handler = twoRegisterOp((a) => BigInt.asIntN(16, a)); // 109
const zeroExtend16Handler = twoRegisterOp((a) => a & 0xFFFFn); // 110

// 111
// Reverse bytes by shifting masking then shifting back to its new position. 
// we are flipping the bytes of an 8byte integer. 
// E.g. 0b00000001 makes 0b10000000
const reverseBytesHandler = twoRegisterOp((a) => {
    let val = 0n; // make a 64-bit integer to store the reversed value
    for (let i = 0; i < 8; i++) {
        val |= ((a >> BigInt(i * 8)) // |= is bitwise OR assignment, shifting the i-th byte to the right
            & 0xffn) /// mask 
            << BigInt((7 - i) * 8); // shifting left to its new position
    }
    return val;
});


// A.5.10

// Store indirect ops
// storeInd for indirect memory access, where the address is computed from a base register and an immediate offset
const storeInd = (bytes: 1 | 2 | 4 | 8): ExecutionHandler =>
    (state, [rA, rB, imm]) => {
        // Address is 32-bit unsigned (wrap around)
        const addr = ((Number(state.registers[rB]) + Number(imm)) >>> 0);

        if (state.registers[rB] % 8n !== 0n) {
            if (process.env.JAM_DEBUG_VM === "1") {
                console.log(`[storeInd] WARNING: rB (r${rB}) is unaligned: 0x${state.registers[rB].toString(16)}`);
            }
        }

        // Build little-endian byte array from register value
        const data = new Uint8Array(bytes);
        let val = state.registers[rA];
        for (let i = 0; i < bytes; i++) {
            data[i] = Number((val >> BigInt(8 * i)) & 0xFFn);
        }

        if (process.env.JAM_WATCH_32760 === "1" && addr === 0x32760 && _watch32760StoreFirst) {
            _watch32760StoreFirst = false;
            console.log(
                `[watch:0x32760:first] pc=${state.pc} storeInd${bytes * 8} rA=r${rA} val=0x${val.toString(16)} bytes=[${Array.from(data).map(b => '0x' + b.toString(16).padStart(2, '0')).join(',')}]`
            );
        }

        if (process.env.JAM_DEBUG_VM === "1") {
            if (DBG_STEP) console.log("storeInd called with operands:", { rA, rB, imm, addr, data });
        }
        // Attempt write – may return a PageFault state
        const stateAfter = writeBytesVm(state, addr, data);

        // console.log("storeInd after writeBytes:", {
        //   rA, rB, imm, addr, data, stateAfter
        // });


        // If writeBytes set PageFault, just propagate that state
        if (stateAfter.exit?.type === ExitReasonType.PageFault) return stateAfter;

        return {
            ...stateAfter,
            pc: nextPc(stateAfter),
            // gas: stateAfter.gas - GAS_PER_INSTRUCTION,
            exit: { type: ExitReasonType.Continue },
        };
    };

const storeIndU8Handler = storeInd(1); // 120
const storeIndU16Handler = storeInd(2); // 121
const storeIndU32Handler = storeInd(4); // 122
const storeIndU64Handler = storeInd(8); // 123

const loadInd =
    (bytes: 1 | 2 | 4 | 8, signed: boolean): ExecutionHandler =>
        (state, [rA, rB, imm]) => {
            // Address is 32-bit unsigned (wrap around)
            const addr = ((Number(state.registers[rB]) + Number(imm)) >>> 0);
            if (process.env.JAM_DEBUG_VM === "1") {
                if (DBG_STEP) console.log(`[loadInd] rA=${rA} rB=${rB} reg[rB]=0x${state.registers[rB].toString(16)} imm=${imm} addr=0x${addr.toString(16)}`);
            }

            // memory-access + protection
            const { bytes: buf, state: s1 } = readBytesVm(state, addr, bytes);
            if (!buf) return s1; // early-exit on PageFault

            let value = 0n;
            for (let i = 0; i < bytes; i++)
                value |= BigInt(buf[i]) << (8n * BigInt(i));

            if (signed) value = BigInt.asIntN(bytes * 8, value);

            const regs = s1.registers.slice();
            regs[rA] = value;

            return {
                ...s1,
                registers: regs,
                pc: nextPc(s1),
                // gas       : s1.gas - GAS_PER_INSTRUCTION,
                exit: { type: ExitReasonType.Continue },
            };
        };

// Load indirect ops
const loadIndU8Handler = loadInd(1, false);  // 124
const loadIndI8Handler = loadInd(1, true);   // 125
const loadIndU16Handler = loadInd(2, false);  // 126
const loadIndI16Handler = loadInd(2, true);   // 127
const loadIndU32Handler = loadInd(4, false);  // 128
const loadIndI32Handler = loadInd(4, true);   // 129
const loadIndU64Handler = loadInd(8, false);  // 130

const twoRegImmOp = (fn: (regVal: bigint, imm: bigint) => bigint): ExecutionHandler =>
    (state, [rA, rB, imm]) => {
        const registers = state.registers.slice();
        const result = fn(registers[rB], imm);
        if (process.env.JAM_DEBUG_VM === "1") {
            if (DBG_STEP) console.log(`[twoRegImmOp] rA=${rA} rB=${rB} reg[rB]=0x${registers[rB].toString(16)} imm=${imm} result=0x${result.toString(16)}`);
        }
        registers[rA] = result;
        return {
            ...state,
            registers, pc: nextPc(state),
            // gas: state.gas - GAS_PER_INSTRUCTION, 
            exit: { type: ExitReasonType.Continue }
        };
    };

// twoRegImmOp: Arithmetic and logical using twoRegImmOp
const addImm32Handler = twoRegImmOp((a, imm) => sext32((a + imm) & 0xFFFFFFFFn)); // 131
const andImmHandler = twoRegImmOp((a, imm) => a & imm);                 // 132
const xorImmHandler = twoRegImmOp((a, imm) => a ^ imm);             // XOR 133
const orImmHandler = twoRegImmOp((a, imm) => a | imm);              // OR 134
const mulImm32Handler = twoRegImmOp((a, imm) => sext32((a * imm) & 0xFFFFFFFFn)); // 135

// less than (signed and unsigned)
// const set_lt_u_imm = setCompareImm((a, b) => a < b); // 136

// opcode 136 (unsigned less than immediate)
const setLtUImmHandler: ExecutionHandler = (state, [rA, rB, imm]) => {
    const registers = state.registers.slice();
    // Use asUintN for proper unsigned comparison (handles negative bigints)
    registers[rA] = BigInt.asUintN(64, state.registers[rB]) < BigInt.asUintN(64, BigInt(imm)) ? 1n : 0n;
    return {
        ...state,
        registers,
        pc: nextPc(state),
        // gas: state.gas - GAS_PER_INSTRUCTION,
        exit: { type: ExitReasonType.Continue },
    };
};

// opcode 137 (signed less than immediate)
const setLtSImmHandler: ExecutionHandler = (state, [rA, rB, imm]) => {
    const registers = state.registers.slice();
    registers[rA] = BigInt.asIntN(64, state.registers[rB]) < BigInt.asIntN(64, BigInt(imm)) ? 1n : 0n;
    return {
        ...state,
        registers,
        pc: nextPc(state),
        // gas: state.gas - GAS_PER_INSTRUCTION,
        exit: { type: ExitReasonType.Continue },
    };
};

// opcode 138 shift left logical immediate 32 bits
const shloLImm32Handler = twoRegImmOp((rB, imm) => sext32((rB << BigInt(imm % 32n)) & 0xFFFFFFFFn)); // 138


// opcode 139 shift right logical immediate 32 bits
const shloRImm32Handler = twoRegImmOp((rB, imm) => sext32((rB & 0xFFFFFFFFn) >> BigInt(imm % 32n))); // 139

// opcode 140: shift right arithmetic immediate 32 bits
const sharRImm32Handler = twoRegImmOp((rB, imm) =>
    BigInt.asIntN(32, rB & 0xFFFFFFFFn) >> BigInt(imm % 32n) // 140 
);

// opcode 141: negate and add immediate 32 bits - result sign-extended to 64 bits
const negAddImm32Handler = twoRegImmOp((rB, imm) => {
    const result32 = (BigInt(imm) + (1n << 32n) - (rB & 0xFFFFFFFFn)) & 0xFFFFFFFFn;
    return BigInt.asIntN(64, BigInt.asIntN(32, result32));  // sign-extend 32 to 64 bit
}); // 141


// greater than (signed and unsigned)
// opcode 142 (unsigned greater than immediate)
const setGtUImmHandler: ExecutionHandler = (state, [rA, rB, imm]) => {
    const registers = state.registers.slice();
    registers[rA] = state.registers[rB] > BigInt(imm) ? 1n : 0n;
    return {
        ...state,
        registers,
        pc: nextPc(state),
        // gas: state.gas - GAS_PER_INSTRUCTION,
        exit: { type: ExitReasonType.Continue },
    };
};

// opcode 143 (signed greater than immediate)
const setGtSImmHandler: ExecutionHandler = (state, [rA, rB, imm]) => {
    const registers = state.registers.slice();
    registers[rA] = BigInt.asIntN(64, state.registers[rB]) > BigInt.asIntN(64, BigInt(imm)) ? 1n : 0n;
    return {
        ...state,
        registers,
        pc: nextPc(state),
        // gas: state.gas - GAS_PER_INSTRUCTION,
        exit: { type: ExitReasonType.Continue },
    };
};

// opcode 144: shift left logical immediate alternative 32 bits
const shloLImmAlt32Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => sext32(BigInt.asUintN(32, BigInt(imm) << (rB & 0x1Fn)))
);

// opcode 145: shift right logical immediate alternative 32 bits
const shloRImmAlt32Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => sext32(BigInt.asUintN(32, BigInt(imm) >> (rB & 0x1Fn)))
);

// opcode 146: shift right arithmetic immediate alternative 32 bits
const sharRImmAlt32Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asIntN(32, BigInt.asIntN(32, imm) >> (rB & 0x1Fn))
);


// 147
//  Moves the imm value to destination register rA if source rB is exactly zero, else destination is left unchanged
const cmovIzImmHandler: ExecutionHandler = (state, [rA, rB, imm]) => {
    const registers = state.registers.slice();

    // Check if the source register rB is zero
    registers[rA] = registers[rB] === 0n ? BigInt(imm) : registers[rA];

    return {
        ...state,
        registers,
        pc: nextPc(state),
        // gas: state.gas - GAS_PER_INSTRUCTION, 
        exit: { type: ExitReasonType.Continue }
    };
};

// 148
// Moves the imm value to destination register rA if source rB is not zero, else destination is left unchanged
const cmovNzImmHandler: ExecutionHandler = (state, [rA, rB, imm]) => {
    const registers = state.registers.slice();

    // Check if rB is not zero, if so, set rA to imm, else keep rA unchanged
    registers[rA] = registers[rB] !== 0n ? BigInt(imm) : registers[rA];

    return {
        ...state,
        registers,
        pc: nextPc(state),
        // gas: state.gas - GAS_PER_INSTRUCTION, 
        exit: { type: ExitReasonType.Continue }
    };
};


const addImm64Handler: ExecutionHandler = twoRegImmOp((a, imm) => (a + imm) & 0xFFFFFFFFFFFFFFFFn); // 149
const mulImm64Handler: ExecutionHandler = twoRegImmOp((a, imm) => (a * imm) & 0xFFFFFFFFFFFFFFFFn); // 150

const shloLImm64Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asUintN(64, rB << (imm & 0x3Fn))
); // 151

const shloRImm64Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asUintN(64, rB) >> (imm & 0x3Fn)  // logical shift: unsigned first
); // 152

const sharRImm64Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asIntN(64, BigInt.asIntN(64, rB) >> (imm & 0x3Fn))
); // 153

const negAddImm64Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asUintN(64, (imm + (1n << 64n) - rB))
); // 154

const shloLImmAlt64Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asUintN(64, imm << (rB & 0x3Fn))
); // 155

const shloRImmAlt64Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asUintN(64, BigInt.asUintN(64, imm) >> (rB & 0x3Fn))
); // 156

const sharRImmAlt64Handler: ExecutionHandler = twoRegImmOp(
    (rB, imm) => BigInt.asIntN(64, BigInt.asIntN(64, imm) >> (rB & 0x3Fn))
); // 157

const rotateR64ImmHandler: ExecutionHandler = twoRegImmOp((rB, imm) => {
    const shift = Number(imm & 0x3Fn);
    return BigInt.asUintN(64, (rB >> BigInt(shift)) | (rB << BigInt(64 - shift)));
}); // 158

const rotateR64ImmAltHandler: ExecutionHandler = twoRegImmOp((rB, imm) => {
    const shift = Number(rB & 0x3Fn);
    return BigInt.asUintN(64, (imm >> BigInt(shift)) | (imm << BigInt(64 - shift)));
}); // 159

const rotateR32ImmHandler: ExecutionHandler = twoRegImmOp((rB, imm) => {
    const shift = Number(imm & 0x1Fn);
    const val32 = BigInt.asUintN(32, rB);
    return sext32(BigInt.asUintN(32, (val32 >> BigInt(shift)) | (val32 << BigInt(32 - shift))));
}); // 160

const rotateR32ImmAltHandler: ExecutionHandler = twoRegImmOp((rB, imm) => {
    const shift = Number(rB & 0x1Fn);
    const val32 = BigInt.asUintN(32, imm);
    return sext32(BigInt.asUintN(32, (val32 >> BigInt(shift)) | (val32 << BigInt(32 - shift))));
}); // 161

const branchRegisterHandler = (
    condition: (regA: bigint, regB: bigint) => boolean
): ExecutionHandler => (state, [rA, rB, offRaw]) => {

    const bbs = state.context?.basicBlockStarts;
    if (!bbs) return panic(state);

    const regAVal = state.registers[rA];
    const regBVal = state.registers[rB];
    const taken = condition(regAVal, regBVal);
    // offRaw is already sign-extended by the decoder's readSignedLENumber
    const off = Number(offRaw);
    const targetPc = state.pc + off;

    if (process.env.JAM_DEBUG_VM === "1") {
        if (DBG_STEP) console.log(`[branch] pc=${state.pc} op=${state.code[state.pc]} rA=${rA} rB=${rB} valA=0x${regAVal.toString(16)} valB=0x${regBVal.toString(16)} off=${off} target=${targetPc} taken=${taken}`);
    }

    const { exitReason, pc } = branch(targetPc, taken, bbs, state.pc);


    return {
        ...state,
        pc: taken ? pc : nextPc(state),
        // No additional gas - base cost of 1 already charged in executeSingleStep
        exit: { type: exitReason },
    };
};

const branchEqHandler = branchRegisterHandler((a, b) => a === b); // 170
const branchNeHandler = branchRegisterHandler((a, b) => a !== b); // 171
// For unsigned comparisons, we need to mask to 64 bits first to handle negative values
const branchLtUHandler = branchRegisterHandler((a, b) => BigInt.asUintN(64, a) < BigInt.asUintN(64, b));  // 172
const branchLtSHandler = branchRegisterHandler((a, b) => BigInt.asIntN(64, a) < BigInt.asIntN(64, b));  // 173
const branchGeUHandler = branchRegisterHandler((a, b) => BigInt.asUintN(64, a) >= BigInt.asUintN(64, b));  // 174
const branchGeSHandler = branchRegisterHandler((a, b) => BigInt.asIntN(64, a) >= BigInt.asIntN(64, b)); // 175

const loadImmJumpIndHandler: ExecutionHandler = (state, [rA, rB, immX, immY]) => {
    const bbs = state.context?.basicBlockStarts;
    const jt = state.context?.jumpTable ?? [];
    if (!bbs) return panic(state);


    const registers = state.registers.slice();

    // Load immediate vX directly into rA
    registers[Number(rA)] = (BigInt(immX) & 0xFFFFFFFFn); // we mask because rA is 32-bit

    // Compute the indirect jump address as (wB + vY) mod 2^32
    const jumpIndex = Number((state.registers[rB] + BigInt(immY)) & 0xFFFFFFFFn);

    // djump via the jump table to find actual target pc
    const { pc, exitReason } = djump(jumpIndex, jt, bbs);

    if (process.env.JAM_DEBUG_VM === "1") {
        if (DBG_STEP) console.log(`[load_imm_jump_ind] pc=${state.pc} op=${state.code[state.pc]} rA=${rA} rB=${rB} immX=${immX} immY=${immY} rBVal=0x${state.registers[rB].toString(16)} jumpIndex=${jumpIndex} target=${pc}`);
    }


    return {
        ...state,
        registers,
        pc,
        // load_imm_jump_ind: base cost of 1 already charged in executeSingleStep
        exit: { type: exitReason },
    };
};

const threeRegOp = (
    fn: (a: bigint, b: bigint) => bigint): ExecutionHandler =>
    (s, [rA, rB, rD]) => {
        const regs = s.registers.slice();
        const valA = regs[rA];
        const valB = regs[rB];
        const result = fn(valA, valB);
        if (process.env.JAM_DEBUG_VM === "1") {
            if (DBG_STEP) console.log(`[threeRegOp] rD=${rD} rA=${rA} rB=${rB} valA=0x${valA.toString(16)} valB=0x${valB.toString(16)} result=0x${result.toString(16)}`);
        }
        regs[rD] = result;

        return {
            ...s,
            registers: regs,
            pc: nextPc(s),
            // gas: s.gas - GAS_PER_INSTRUCTION,
            exit: { type: ExitReasonType.Continue }
        };
    };

// mask BigInt to lowest 32 bits
const low32 = (x: bigint) => x & 0xFFFF_FFFFn;
// GP A.5: 32-bit threeRegOps sign-extend via sext32 (defined above)

// sign-extend lowest 32 bits to 64-bit BigInt
const toSigned32 = (x: bigint) => BigInt.asIntN(32, x);

const add32Handler = threeRegOp((a, b) => sext32(low32(a + b))); // 190
const sub32Handler = threeRegOp((a, b) => sext32(low32(a + (0x1_0000_0000n - low32(b))))); // 191
const mul32Handler = threeRegOp((a, b) => sext32(low32(a * b))); // 192
const divU32Handler = threeRegOp((a, b) => low32(b) === 0n ? sext32(0xFFFF_FFFFn) : sext32(low32(a) / low32(b))); // 193

// 194
const divS32Handler = threeRegOp((a, b) => {
    const a32 = toSigned32(a);
    const b32 = toSigned32(b);

    if (b32 === 0n) return 0xFFFF_FFFFn; // division-by-zero case
    if (a32 === -0x8000_0000n && b32 === -1n) return 0x8000_0000n; // special saturation case

    // Regular signed division, then converted back to unsigned 32-bit storage
    return low32(a32 / b32);
});

const remU32Handler = threeRegOp((a, b) => low32(b) === 0n ? sext32(low32(a)) : sext32(low32(a) % low32(b))); // 195

// 196
const remS32Handler = threeRegOp((a, b) => {
    const A = toSigned32(a), B = toSigned32(b);
    if (B === 0n) return 0n;
    if (A === (-0x8000_0000n) && B === -1n) return 0n;
    return low32(BigInt.asIntN(32, A % B));
});

const shloL32Handler = threeRegOp((a, b) => sext32(low32(a << (b & 31n)))); // 197
const shloR32Handler = threeRegOp((a, b) => sext32(low32(a) >> (b & 31n))); // 198

// 199
const sharR32Handler = threeRegOp((a, b) => {
    const a32 = toSigned32(a);
    return low32(a32 >> (b & 31n));
});

const low64 = (x: bigint) => x & 0xFFFFFFFFFFFFFFFFn;

const add64Handler = threeRegOp((a, b) => low64(a + b)); // 200
const sub64Handler = threeRegOp((a, b) => low64(a - b)); // 201
const mul64Handler = threeRegOp((a, b) => low64(a * b)); // 202
const divU64Handler = threeRegOp((a, b) => b === 0n ? 0xFFFFFFFFFFFFFFFFn : low64(a / b)); // 203

// 204
const divS64Handler = threeRegOp((a, b) => {
    const sa = toSigned64(a), sb = toSigned64(b);
    if (sb === 0n) return 0xFFFFFFFFFFFFFFFFn;
    if (sa === -0x8000000000000000n && sb === -1n) return sa;
    return low64(sa / sb);
});

const remU64Handler = threeRegOp((a, b) => b === 0n ? a : low64(a % b)); // 205

// 206
const remS64Handler = threeRegOp((a, b) => {
    const sa = toSigned64(a), sb = toSigned64(b);
    if (sa === -0x8000000000000000n && sb === -1n) return 0n;
    return low64(sa % sb);
});

const shloL64Handler = threeRegOp((a, b) => low64(a << (b % 64n))); // 207
const shloR64Handler = threeRegOp((a, b) => low64(BigInt.asUintN(64, a) >> (b % 64n))); // 208
const sharR64Handler = threeRegOp((a, b) => toSigned64(a) >> (b % 64n)); // 209
const andHandler = threeRegOp((a, b) => a & b); // 210
const xorHandler = threeRegOp((a, b) => a ^ b); // 211
const orHandler = threeRegOp((a, b) => a | b); // 212
const mulUpperSSHandler = threeRegOp((a, b) => BigInt.asIntN(64, (BigInt.asIntN(64, a) * BigInt.asIntN(64, b)) >> 64n)); // 213
const mulUpperUUHandler = threeRegOp((a, b) => (a * b) >> 64n); // 214
const mulUpperSUHandler = threeRegOp((a, b) => BigInt.asIntN(64, (BigInt.asIntN(64, a) * b) >> 64n)); // 215
// Use asUintN for proper unsigned comparison (handles negative bigints)
const setLtUHandler = threeRegOp((a, b) => (BigInt.asUintN(64, a) < BigInt.asUintN(64, b) ? 1n : 0n)); // 216
const setLtSHandler = threeRegOp((a, b) => (toSigned64(a) < toSigned64(b) ? 1n : 0n)); // 217

// 218: GP A.5.13 cmov_iz — if φB = 0 then φ'D = φA
const cmovIzHandler: ExecutionHandler = (s, [rA, rB, rD]) => {
    const regs = s.registers.slice();
    if (regs[rB] === 0n) regs[rD] = regs[rA];
    return {
        ...s, registers: regs, pc: nextPc(s),
    };
};

// 219 - cmov_nz: φ′D = φA if φB ≠ 0, otherwise φD
// Graypaper A.31: operands are [rA, rB, rD] where rB is condition, rA is source, rD is dest
const cmovNzHandler: ExecutionHandler = (s, [rA, rB, rD]) => {
    const regs = s.registers.slice();
    if (regs[rB] !== 0n) regs[rD] = regs[rA];  // if φB ≠ 0, then φ′D = φA
    return {
        ...s, registers: regs, pc: nextPc(s),
        // gas: s.gas - GAS_PER_INSTRUCTION 
    };
};

// Rotate handlers - must mask 'a' to unsigned BEFORE right shift because BigInt >> is arithmetic (sign-extending)
const MASK_64 = 0xFFFF_FFFF_FFFF_FFFFn;
const MASK_32 = 0xFFFF_FFFFn;
const rotL64Handler = threeRegOp((a, b) => {
    const au = a & MASK_64;  // ensure unsigned
    const shift = b % 64n;
    return ((au << shift) | (au >> (64n - shift))) & MASK_64;
}); // 220
const rotL32Handler = threeRegOp((a, b) => {
    const au = a & MASK_32;
    const shift = b % 32n;
    return sext32(((au << shift) | (au >> (32n - shift))) & MASK_32);
}); // 221
const rotR64Handler = threeRegOp((a, b) => {
    const au = a & MASK_64;  // ensure unsigned
    const shift = b % 64n;
    return ((au >> shift) | (au << (64n - shift))) & MASK_64;
}); // 222
const rotR32Handler = threeRegOp((a, b) => {
    const au = a & MASK_32;
    const shift = b % 32n;
    return sext32(((au >> shift) | (au << (32n - shift))) & MASK_32);
}); // 223
const andInvHandler = threeRegOp((a, b) => a & (~b & 0xFFFF_FFFF_FFFF_FFFFn)); // 224
const orInvHandler = threeRegOp((a, b) => a | (~b & 0xFFFF_FFFF_FFFF_FFFFn)); // 225
const xnorHandler = threeRegOp((a, b) => ~(a ^ b) & 0xFFFF_FFFF_FFFF_FFFFn); // 226
const maxSignedHandler = threeRegOp((a, b) => BigInt.asIntN(64, a) > BigInt.asIntN(64, b) ? BigInt.asIntN(64, a) : BigInt.asIntN(64, b));
// Use asUintN for proper unsigned comparison (handles negative bigints)
const maxUnsignedHandler = threeRegOp((a, b) => BigInt.asUintN(64, a) > BigInt.asUintN(64, b) ? a : b);
const minSignedHandler = threeRegOp((a, b) => BigInt.asIntN(64, a) < BigInt.asIntN(64, b) ? BigInt.asIntN(64, a) : BigInt.asIntN(64, b));
// Use asUintN for proper unsigned comparison (handles negative bigints)
const minUnsignedHandler = threeRegOp((a, b) => BigInt.asUintN(64, a) < BigInt.asUintN(64, b) ? a : b);

export const instructionHandlers: Record<number, ExecutionHandler> = {
    [Opcodes.trap]: trapHandler,
    [Opcodes.ecalli]: ecalliHandler,
    [Opcodes.fallthrough]: fallthroughHandler,
    [Opcodes.load_imm_64]: loadImm64Handler,
    [Opcodes.store_imm_u8]: storeImmU8Handler,
    [Opcodes.store_imm_u16]: storeImmU16Handler,
    [Opcodes.store_imm_u32]: storeImmU32Handler,
    [Opcodes.store_imm_u64]: storeImmU64Handler,
    [Opcodes.jump]: jumpHandler,
    [Opcodes.jump_ind]: jumpIndHandler,
    [Opcodes.load_imm]: loadImmHandler,
    [Opcodes.load_u8]: loadU8Handler,
    [Opcodes.load_i8]: loadI8Handler,
    [Opcodes.load_u16]: loadU16Handler,
    [Opcodes.load_i16]: loadI16Handler,
    [Opcodes.load_u32]: loadU32Handler,
    [Opcodes.load_i32]: loadI32Handler,
    [Opcodes.load_u64]: loadU64Handler,
    [Opcodes.store_u8]: storeU8Handler,
    [Opcodes.store_u16]: storeU16Handler,
    [Opcodes.store_u32]: storeU32Handler,
    [Opcodes.store_u64]: storeU64Handler,
    [Opcodes.store_imm_ind_u8]: storeImmIndU8Handler,
    [Opcodes.store_imm_ind_u16]: storeImmIndU16Handler,
    [Opcodes.store_imm_ind_u32]: storeImmIndU32Handler,
    [Opcodes.store_imm_ind_u64]: storeImmIndU64Handler,
    [Opcodes.load_imm_jump]: loadImmJumpHandler,
    [Opcodes.branch_eq_imm]: branchEqImmHandler,
    [Opcodes.branch_ne_imm]: branchNeImmHandler,
    [Opcodes.branch_lt_u_imm]: branchLtUImmHandler,
    [Opcodes.branch_le_u_imm]: branchLeUImmHandler,
    [Opcodes.branch_ge_u_imm]: branchGeUImmHandler,
    [Opcodes.branch_gt_u_imm]: branchGtUImmHandler,
    [Opcodes.branch_lt_s_imm]: branchLtSImmHandler,
    [Opcodes.branch_le_s_imm]: branchLeSImmHandler,
    [Opcodes.branch_ge_s_imm]: branchGeSImmHandler,
    [Opcodes.branch_gt_s_imm]: branchGtSImmHandler,
    [Opcodes.move_reg]: moveRegHandler,
    [Opcodes.sbrk]: sbrkHandler,
    [Opcodes.count_set_bits_64]: countSetBits64Handler,
    [Opcodes.count_set_bits_32]: countSetBits32Handler,
    [Opcodes.leading_zero_bits_64]: leadingZeroBits64Handler,
    [Opcodes.leading_zero_bits_32]: leadingZeroBits32Handler,
    [Opcodes.trailing_zero_bits_64]: trailingZeroBits64Handler,
    [Opcodes.trailing_zero_bits_32]: trailingZeroBits32Handler,
    [Opcodes.sign_extend_8]: signExtend8Handler,
    [Opcodes.sign_extend_16]: signExtend16Handler,
    [Opcodes.zero_extend_16]: zeroExtend16Handler,
    [Opcodes.reverse_bytes]: reverseBytesHandler,
    [Opcodes.store_ind_u8]: storeIndU8Handler,
    [Opcodes.store_ind_u16]: storeIndU16Handler,
    [Opcodes.store_ind_u32]: storeIndU32Handler,
    [Opcodes.store_ind_u64]: storeIndU64Handler,
    [Opcodes.load_ind_u8]: loadIndU8Handler,
    [Opcodes.load_ind_i8]: loadIndI8Handler,
    [Opcodes.load_ind_u16]: loadIndU16Handler,
    [Opcodes.load_ind_i16]: loadIndI16Handler,
    [Opcodes.load_ind_u32]: loadIndU32Handler,
    [Opcodes.load_ind_i32]: loadIndI32Handler,
    [Opcodes.load_ind_u64]: loadIndU64Handler,
    [Opcodes.add_imm_32]: addImm32Handler,
    [Opcodes.and_imm]: andImmHandler,
    [Opcodes.xor_imm]: xorImmHandler,
    [Opcodes.or_imm]: orImmHandler,
    [Opcodes.mul_imm_32]: mulImm32Handler, // 135
    [Opcodes.set_lt_u_imm]: setLtUImmHandler, // 136
    [Opcodes.set_lt_s_imm]: setLtSImmHandler, // 137
    [Opcodes.shlo_l_imm_32]: shloLImm32Handler, // 138  
    [Opcodes.shlo_r_imm_32]: shloRImm32Handler, // 139
    [Opcodes.shar_r_imm_32]: sharRImm32Handler, // 140
    [Opcodes.neg_add_imm_32]: negAddImm32Handler, // 141
    [Opcodes.set_gt_u_imm]: setGtUImmHandler, // 142
    [Opcodes.set_gt_s_imm]: setGtSImmHandler, // 143
    [Opcodes.shlo_l_imm_alt_32]: shloLImmAlt32Handler, // 144
    [Opcodes.shlo_r_imm_alt_32]: shloRImmAlt32Handler, // 145
    [Opcodes.shar_r_imm_alt_32]: sharRImmAlt32Handler, // 146
    [Opcodes.cmov_iz_imm]: cmovIzImmHandler, // 147
    [Opcodes.cmov_nz_imm]: cmovNzImmHandler,
    [Opcodes.add_imm_64]: addImm64Handler,
    [Opcodes.mul_imm_64]: mulImm64Handler,
    [Opcodes.shlo_l_imm_64]: shloLImm64Handler, // 151
    [Opcodes.shlo_r_imm_64]: shloRImm64Handler, // 152
    [Opcodes.shar_r_imm_64]: sharRImm64Handler, // 153
    [Opcodes.neg_add_imm_64]: negAddImm64Handler, // 154
    [Opcodes.shlo_l_imm_alt_64]: shloLImmAlt64Handler, // 155
    [Opcodes.shlo_r_imm_alt_64]: shloRImmAlt64Handler, // 156
    [Opcodes.shar_r_imm_alt_64]: sharRImmAlt64Handler, // 157
    [Opcodes.rot_r_64_imm]: rotateR64ImmHandler, // 158
    [Opcodes.rot_r_64_imm_alt]: rotateR64ImmAltHandler, // 159
    [Opcodes.rot_r_32_imm]: rotateR32ImmHandler, // 160
    [Opcodes.rot_r_32_imm_alt]: rotateR32ImmAltHandler, // 161
    [Opcodes.branch_eq]: branchEqHandler, // 170
    [Opcodes.branch_ne]: branchNeHandler, // 171
    [Opcodes.branch_lt_u]: branchLtUHandler, // 172
    [Opcodes.branch_lt_s]: branchLtSHandler, // 173
    [Opcodes.branch_ge_u]: branchGeUHandler, // 174
    [Opcodes.branch_ge_s]: branchGeSHandler, // 175
    [Opcodes.load_imm_jump_ind]: loadImmJumpIndHandler, // 180
    [Opcodes.add_32]: add32Handler, // 190
    [Opcodes.sub_32]: sub32Handler, // 191
    [Opcodes.mul_32]: mul32Handler, // 192
    [Opcodes.div_u_32]: divU32Handler, // 193
    [Opcodes.div_s_32]: divS32Handler, // 194
    [Opcodes.rem_u_32]: remU32Handler, // 195
    [Opcodes.rem_s_32]: remS32Handler, // 196
    [Opcodes.shlo_l_32]: shloL32Handler, // 197
    [Opcodes.shlo_r_32]: shloR32Handler, // 198
    [Opcodes.shar_r_32]: sharR32Handler, // 199
    [Opcodes.add_64]: add64Handler, // 200
    [Opcodes.sub_64]: sub64Handler, // 201
    [Opcodes.mul_64]: mul64Handler, // 202
    [Opcodes.div_u_64]: divU64Handler, // 203
    [Opcodes.div_s_64]: divS64Handler, // 204
    [Opcodes.rem_u_64]: remU64Handler, // 205
    [Opcodes.rem_s_64]: remS64Handler, // 206
    [Opcodes.shlo_l_64]: shloL64Handler, // 207
    [Opcodes.shlo_r_64]: shloR64Handler, // 208
    [Opcodes.shar_r_64]: sharR64Handler, // 209
    [Opcodes.and]: andHandler, // 210
    [Opcodes.xor]: xorHandler, // 211
    [Opcodes.or]: orHandler, // 212
    [Opcodes.mul_upper_s_s]: mulUpperSSHandler, // 213
    [Opcodes.mul_upper_u_u]: mulUpperUUHandler, // 214
    [Opcodes.mul_upper_s_u]: mulUpperSUHandler, // 215
    [Opcodes.set_lt_u]: setLtUHandler, // 216
    [Opcodes.set_lt_s]: setLtSHandler, // 217
    [Opcodes.cmov_iz]: cmovIzHandler, // 218
    [Opcodes.cmov_nz]: cmovNzHandler, // 219
    [Opcodes.rot_l_64]: rotL64Handler, // 220
    [Opcodes.rot_l_32]: rotL32Handler, // 221
    [Opcodes.rot_r_64]: rotR64Handler, // 222
    [Opcodes.rot_r_32]: rotR32Handler, // 223
    [Opcodes.and_inv]: andInvHandler, // 224
    [Opcodes.or_inv]: orInvHandler, // 225
    [Opcodes.xnor]: xnorHandler, // 226
    [Opcodes.max]: maxSignedHandler, // 227
    [Opcodes.max_u]: maxUnsignedHandler, // 228
    [Opcodes.min]: minSignedHandler, // 229
    [Opcodes.min_u]: minUnsignedHandler, // 230

};
