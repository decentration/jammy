/**
 * Modular Trace Loader for JAM-DUNA trace format
 * 
 * Loads gzip-compressed binary trace streams as defined in TRACING.md:
 * - opcode.gz: 1 byte per step
 * - pc.gz: 8 bytes (uint64 LE) per step
 * - gas.gz: 8 bytes (uint64 LE) per step
 * - r0.gz..r12.gz: 8 bytes (uint64 LE) per step each
 * - loads.gz: 12 bytes (uint32 addr + uint64 value) per step
 * - stores.gz: 12 bytes (uint32 addr + uint64 value) per step
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

export interface ModularTrace {
    stepCount: number;
    opcodes: Uint8Array;
    pcs: BigUint64Array;
    gas: BigUint64Array;
    registers: BigUint64Array[];  // 13 arrays (r0-r12)
    loads?: { address: number; value: bigint }[];
    stores?: { address: number; value: bigint }[];
}

export interface TraceStep {
    step: number;
    opcode: number;
    pc: bigint;
    gas: bigint;
    registers: bigint[];
    load?: { address: number; value: bigint };
    store?: { address: number; value: bigint };
}

export interface TraceDiscrepancy {
    step: number;
    field: 'opcode' | 'pc' | 'gas' | 'register' | 'load' | 'store';
    registerIndex?: number;
    expected: bigint | number;
    actual: bigint | number;
}


//Decompress a gzip file and return raw bytes
function loadGzipFile(filePath: string): Buffer {
    const compressed = fs.readFileSync(filePath);
    return zlib.gunzipSync(new Uint8Array(compressed));
}

// Convert a Buffer of little-endian uint64s to BigUint64Array
function bufferToBigUint64Array(buf: Buffer): BigUint64Array {
    const count = Math.floor(buf.length / 8);
    const result = new BigUint64Array(count);
    for (let i = 0; i < count; i++) {
        result[i] = buf.readBigUInt64LE(i * 8);
    }
    return result;
}


//Parse loads/stores stream: 12 bytes per entry (uint32 addr + uint64 value)
function parseMemoryStream(buf: Buffer): { address: number; value: bigint }[] {
    const entrySize = 12;
    const count = Math.floor(buf.length / entrySize);
    const result: { address: number; value: bigint }[] = [];
    for (let i = 0; i < count; i++) {
        const offset = i * entrySize;
        const address = buf.readUInt32LE(offset);
        const value = buf.readBigUInt64LE(offset + 4);
        result.push({ address, value });
    }
    return result;
}


// Load a modular trace from a directory containing .gz files
export function loadModularTrace(traceDir: string): ModularTrace {
    // Load required streams
    const opcodePath = path.join(traceDir, 'opcode.gz');
    const pcPath = path.join(traceDir, 'pc.gz');
    const gasPath = path.join(traceDir, 'gas.gz');

    if (!fs.existsSync(opcodePath)) {
        throw new Error(`Trace directory missing opcode.gz: ${traceDir}`);
    }

    const opcodes = new Uint8Array(loadGzipFile(opcodePath));
    const stepCount = opcodes.length;

    const pcs = fs.existsSync(pcPath)
        ? bufferToBigUint64Array(loadGzipFile(pcPath))
        : new BigUint64Array(stepCount);

    const gas = fs.existsSync(gasPath)
        ? bufferToBigUint64Array(loadGzipFile(gasPath))
        : new BigUint64Array(stepCount);

    // Load register streams r0-r12
    const registers: BigUint64Array[] = [];
    for (let i = 0; i <= 12; i++) {
        const regPath = path.join(traceDir, `r${i}.gz`);
        if (fs.existsSync(regPath)) {
            registers.push(bufferToBigUint64Array(loadGzipFile(regPath)));
        } else {
            registers.push(new BigUint64Array(stepCount));
        }
    }

    // Load optional memory streams
    const loadsPath = path.join(traceDir, 'loads.gz');
    const storesPath = path.join(traceDir, 'stores.gz');

    const loads = fs.existsSync(loadsPath)
        ? parseMemoryStream(loadGzipFile(loadsPath))
        : undefined;

    const stores = fs.existsSync(storesPath)
        ? parseMemoryStream(loadGzipFile(storesPath))
        : undefined;

    return { stepCount, opcodes, pcs, gas, registers, loads, stores };
}

//Get a single step from a modular trace 
export function getTraceStep(trace: ModularTrace, step: number): TraceStep {
    if (step < 0 || step >= trace.stepCount) {
        throw new Error(`Step ${step} out of range [0, ${trace.stepCount})`);
    }

    return {
        step,
        opcode: trace.opcodes[step],
        pc: trace.pcs[step],
        gas: trace.gas[step],
        registers: trace.registers.map(r => r[step]),
        load: trace.loads?.[step],
        store: trace.stores?.[step],
    };
}


//Compare a local execution step against a reference trace step
//Returns null if they match, or a discrepancy description
export function compareTraceStep(
    step: number,
    localOpcode: number,
    localPc: bigint,
    localGas: bigint,
    localRegisters: bigint[],
    reference: ModularTrace
): TraceDiscrepancy | null {
    if (step >= reference.stepCount) {
        return null; // Beyond reference trace
    }

    const refStep = getTraceStep(reference, step);

    // Compare opcode
    if (localOpcode !== refStep.opcode) {
        return { step, field: 'opcode', expected: refStep.opcode, actual: localOpcode };
    }

    // Compare PC
    if (localPc !== refStep.pc) {
        return { step, field: 'pc', expected: refStep.pc, actual: localPc };
    }

    // Compare gas
    if (localGas !== refStep.gas) {
        return { step, field: 'gas', expected: refStep.gas, actual: localGas };
    }

    // Compare registers
    for (let i = 0; i < Math.min(localRegisters.length, 13); i++) {
        if (localRegisters[i] !== refStep.registers[i]) {
            return {
                step,
                field: 'register',
                registerIndex: i,
                expected: refStep.registers[i],
                actual: localRegisters[i],
            };
        }
    }

    return null; // No discrepancy
}


// Binary search to find the first divergence step (O(log N))
export function findFirstDivergence(
    localTrace: ModularTrace,
    referenceTrace: ModularTrace
): number | null {
    const maxSteps = Math.min(localTrace.stepCount, referenceTrace.stepCount);

    // Check if traces are identical
    let low = 0;
    let high = maxSteps - 1;
    let firstDivergence: number | null = null;

    while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const localStep = getTraceStep(localTrace, mid);
        const refStep = getTraceStep(referenceTrace, mid);

        // Check if this step diverges
        const diverges =
            localStep.opcode !== refStep.opcode ||
            localStep.pc !== refStep.pc ||
            localStep.gas !== refStep.gas ||
            localStep.registers.some((r, i) => r !== refStep.registers[i]);

        if (diverges) {
            firstDivergence = mid;
            high = mid - 1; // Look for earlier divergence
        } else {
            low = mid + 1; // Divergence must be later
        }
    }

    return firstDivergence;
}

/**
 * Print a summary of a trace
 */
export function printTraceSummary(trace: ModularTrace, label: string): void {
    console.log(`=== ${label} ===`);
    console.log(`  Steps: ${trace.stepCount}`);
    if (trace.stepCount > 0) {
        const first = getTraceStep(trace, 0);
        const last = getTraceStep(trace, trace.stepCount - 1);
        console.log(`  First step: PC=${first.pc} opcode=${first.opcode} gas=${first.gas}`);
        console.log(`  Last step: PC=${last.pc} opcode=${last.opcode} gas=${last.gas}`);
    }
}

/**
 * Print steps around a divergence point for debugging
 */
export function printDivergenceContext(
    localTrace: ModularTrace,
    referenceTrace: ModularTrace,
    divergeStep: number,
    context: number = 3
): void {
    const startStep = Math.max(0, divergeStep - context);
    const endStep = Math.min(
        Math.min(localTrace.stepCount, referenceTrace.stepCount) - 1,
        divergeStep + context
    );

    console.log(`\n=== Divergence at step ${divergeStep} (showing ${startStep}-${endStep}) ===`);

    for (let step = startStep; step <= endStep; step++) {
        const local = getTraceStep(localTrace, step);
        const ref = getTraceStep(referenceTrace, step);
        const marker = step === divergeStep ? '>>> ' : '    ';

        console.log(`${marker}Step ${step}:`);
        console.log(`      LOCAL:  PC=${local.pc.toString().padStart(6)} op=${local.opcode.toString().padStart(3)} gas=${local.gas.toString().padStart(8)}`);
        console.log(`      REF:    PC=${ref.pc.toString().padStart(6)} op=${ref.opcode.toString().padStart(3)} gas=${ref.gas.toString().padStart(8)}`);

        // Show register differences
        for (let r = 0; r < 13; r++) {
            if (local.registers[r] !== ref.registers[r]) {
                console.log(`      >>> r${r}: local=0x${local.registers[r].toString(16)} ref=0x${ref.registers[r].toString(16)}`);
            }
        }
    }
}
