/**
 * Modular Trace Emitter for Your PVM
 * 
 * Emits PVM execution traces in the jam-duna modular format
 * for direct binary comparison with reference traces.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { InterpreterState } from '../../../../risc-pvm/interpreter/types';
import { ModularTrace } from './traceLoader';

export class ModularTraceEmitter {
    private opcodes: number[] = [];
    private pcs: bigint[] = [];
    private gasValues: bigint[] = [];
    private registers: bigint[][] = Array.from({ length: 13 }, () => []);
    private loads: { address: number; value: bigint }[] = [];
    private stores: { address: number; value: bigint }[] = [];

    /**
     * Record a single step of PVM execution
     * 
     * @param state The interpreter state AFTER executing the instruction
     * @param opcode The opcode that was executed
     * @param pcBefore The PC BEFORE the instruction executed
     */
    recordStep(
        state: InterpreterState,
        opcode: number,
        pcBefore: number | bigint
    ): void {
        this.opcodes.push(opcode);
        this.pcs.push(BigInt(pcBefore));
        this.gasValues.push(state.gas);

        for (let i = 0; i < 13; i++) {
            this.registers[i].push(state.registers[i] ?? 0n);
        }
    }

    /**
     * Record a memory load operation
     */
    recordLoad(address: number, value: bigint): void {
        this.loads.push({ address, value });
    }

    /**
     * Record a memory store operation
     */
    recordStore(address: number, value: bigint): void {
        this.stores.push({ address, value });
    }

    /**
     * Get the number of recorded steps
     */
    get stepCount(): number {
        return this.opcodes.length;
    }

    /**
     * Convert to ModularTrace for comparison
     */
    toModularTrace(): ModularTrace {
        const stepCount = this.opcodes.length;

        return {
            stepCount,
            opcodes: new Uint8Array(this.opcodes),
            pcs: new BigUint64Array(this.pcs),
            gas: new BigUint64Array(this.gasValues),
            registers: this.registers.map(r => new BigUint64Array(r)),
            loads: this.loads.length > 0 ? [...this.loads] : undefined,
            stores: this.stores.length > 0 ? [...this.stores] : undefined,
        };
    }

    /**
     * Write trace to directory in jam-duna modular format
     */
    async writeToDirectory(outputDir: string): Promise<void> {
        fs.mkdirSync(outputDir, { recursive: true });

        // Write opcodes (1 byte each)
        const opcodeBuffer = Buffer.from(this.opcodes);
        fs.writeFileSync(
            path.join(outputDir, 'opcode.gz'),
            zlib.gzipSync(opcodeBuffer)
        );

        // Write PCs (8 bytes each, little-endian)
        const pcBuffer = Buffer.alloc(this.pcs.length * 8);
        for (let i = 0; i < this.pcs.length; i++) {
            pcBuffer.writeBigUInt64LE(this.pcs[i], i * 8);
        }
        fs.writeFileSync(
            path.join(outputDir, 'pc.gz'),
            zlib.gzipSync(pcBuffer)
        );

        // Write gas values (8 bytes each, little-endian)
        const gasBuffer = Buffer.alloc(this.gasValues.length * 8);
        for (let i = 0; i < this.gasValues.length; i++) {
            gasBuffer.writeBigUInt64LE(this.gasValues[i], i * 8);
        }
        fs.writeFileSync(
            path.join(outputDir, 'gas.gz'),
            zlib.gzipSync(gasBuffer)
        );

        // Write register streams (8 bytes each, little-endian)
        for (let r = 0; r <= 12; r++) {
            const regBuffer = Buffer.alloc(this.registers[r].length * 8);
            for (let i = 0; i < this.registers[r].length; i++) {
                regBuffer.writeBigUInt64LE(this.registers[r][i], i * 8);
            }
            fs.writeFileSync(
                path.join(outputDir, `r${r}.gz`),
                zlib.gzipSync(regBuffer)
            );
        }

        // Write loads (12 bytes each: uint32 addr + uint64 value)
        if (this.loads.length > 0) {
            const loadsBuffer = Buffer.alloc(this.loads.length * 12);
            for (let i = 0; i < this.loads.length; i++) {
                loadsBuffer.writeUInt32LE(this.loads[i].address, i * 12);
                loadsBuffer.writeBigUInt64LE(this.loads[i].value, i * 12 + 4);
            }
            fs.writeFileSync(
                path.join(outputDir, 'loads.gz'),
                zlib.gzipSync(loadsBuffer)
            );
        }

        // Write stores (12 bytes each: uint32 addr + uint64 value)
        if (this.stores.length > 0) {
            const storesBuffer = Buffer.alloc(this.stores.length * 12);
            for (let i = 0; i < this.stores.length; i++) {
                storesBuffer.writeUInt32LE(this.stores[i].address, i * 12);
                storesBuffer.writeBigUInt64LE(this.stores[i].value, i * 12 + 4);
            }
            fs.writeFileSync(
                path.join(outputDir, 'stores.gz'),
                zlib.gzipSync(storesBuffer)
            );
        }
    }

    /**
     * Clear all recorded data
     */
    reset(): void {
        this.opcodes = [];
        this.pcs = [];
        this.gasValues = [];
        this.registers = Array.from({ length: 13 }, () => []);
        this.loads = [];
        this.stores = [];
    }
}

/**
 * Helper to get step summary for debugging
 */
export function formatStep(
    step: number,
    opcode: number,
    pc: bigint,
    gas: bigint,
    registers: bigint[]
): string {
    return `[${step.toString().padStart(6)}] PC=${pc.toString().padStart(6)} op=${opcode.toString().padStart(3)} gas=${gas.toString().padStart(8)} r7=0x${registers[7].toString(16).padStart(8, '0')}`;
}
