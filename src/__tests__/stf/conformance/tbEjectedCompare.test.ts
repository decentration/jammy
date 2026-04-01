/**
 * Dual PVM Trace Comparison: @typeberry/lib (public npm) vs Jammy
 * on work_for_ejected_service-2.
 *
 * Uses the published @typeberry/lib package from pvm-debugger 
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it } from '@jest/globals';
import { pvm_interpreter as pvm } from "@typeberry/lib";                                                                                                                                                                                                                                                                  import { JAM_TEST_VECTORS, CHAIN_TYPE } from '../../../consts';
import { encodeProtocolInt, coerceU64, deepConvertHexToBytes, toBytes } from '../../../codecs';
import { buildAccumulateInputSequence } from '../../../codecs/InputSequenceCodec';
import { buildFetchConfigVector } from '../../../risc-pvm/interpreter/host/helpers';

const NONE = 0xFFFFFFFFFFFFFFFFn;
const FETCH_CONFIG = buildFetchConfigVector();
const S = { OK: 255, HALT: 0, PANIC: 1, FAULT: 2, HOST: 3, OOG: 4 } as const;

function readRegs(tb: InstanceType<typeof pvm.DebuggerAdapter>): bigint[] {
    const raw = tb.getRegisters();
    const regs: bigint[] = [];
    for (let i = 0; i < 13; i++) {
        let val = 0n;
        for (let j = 0; j < 8; j++) val |= BigInt(raw[i * 8 + j]) << BigInt(j * 8);
        regs.push(val);
    }
    return regs;
}

function writeRegs(tb: InstanceType<typeof pvm.DebuggerAdapter>, regs: bigint[]): void {
    const raw = new Uint8Array(13 * 8);
    for (let i = 0; i < 13; i++) {
        const val = regs[i] ?? 0n;
        for (let j = 0; j < 8; j++) raw[i * 8 + j] = Number((val >> BigInt(j * 8)) & 0xffn);
    }
    tb.setRegisters(raw);
}

describe('Dual PVM Trace: work_for_ejected_service-2', () => {
    it('step through reference PVM and compare', () => {
        const tvPath = path.join(JAM_TEST_VECTORS, 'stf/accumulate', CHAIN_TYPE, 'work_for_ejected_service-2.json');
        const tv = JSON.parse(fs.readFileSync(tvPath, 'utf8'));
        const preState = deepConvertHexToBytes(tv.pre_state);

        // Extract service 0 blob
        const acct0 = preState.accounts.find((a: any) => a.id === 0);
        const serviceBlob: Uint8Array = acct0.data.preimage_blobs[0].blob;

        // Build FETCH(14) data from test vector input
        const inputData = deepConvertHexToBytes(tv.input);
        const workItems: any[] = [];
        for (const rep of (inputData?.reports ?? [])) {
            for (const item of (rep.results ?? [])) {
                if (item.service_id !== 0) continue;
                let result: Uint8Array | undefined;
                if (item.result?.ok) {
                    result = item.result.ok instanceof Uint8Array ? item.result.ok
                        : new Uint8Array(Buffer.from(String(item.result.ok).replace('0x', ''), 'hex'));
                }
                workItems.push({
                    packageHash: toBytes(rep.package_spec?.hash),
                    exportsRoot: toBytes(rep.package_spec?.exports_root),
                    authorizerHash: toBytes(rep.authorizer_hash),
                    payloadHash: toBytes(item.payload_hash),
                    gas: coerceU64(item.accumulate_gas) ?? 100000n,
                    result: result ?? new Uint8Array(0),
                });
            }
        }
        const fetchOperands = buildAccumulateInputSequence(workItems, []);
        const itemCount = workItems.length || 1;
        const totalGas = 100000n;

        // Extract slot from test vector input
        const tvSlot = tv.input?.slot ?? inputData?.slot ?? 0;
        console.log(`Using slot=${tvSlot} serviceId=0 itemCount=${itemCount}`);
        const argsBytes = new Uint8Array([
            ...encodeProtocolInt(tvSlot),
            ...encodeProtocolInt(0),         // serviceId=0
            ...encodeProtocolInt(itemCount),
        ]);

        // Initialize reference PVM via public @typeberry/lib package
        const refPvm = new pvm.DebuggerAdapter();
        refPvm.resetJAM(serviceBlob, 5, totalGas, argsBytes, true);

        let step = 0;
        let hostCalls = 0;
        const pcTrace: string[] = [];
        const MAX_STEPS = 20000;

        while (step < MAX_STEPS) {
            const status = refPvm.getStatus();
            const pc = refPvm.getProgramCounter();
            const gasLeft = refPvm.getGasLeft();

            // Record PC + registers for trace comparison
            const regs = readRegs(refPvm);
            const regStr = regs.map((r) => (r & 0xFFFFFFFFn).toString(16)).join('\t');
            pcTrace.push(`${step}\t${pc}\t${gasLeft}\t${regStr}`);

            if (status === S.HALT || status === S.PANIC || status === S.OOG || status === S.FAULT) {
                console.log(`Done: status=${status} step=${step} pc=${pc} gasLeft=${gasLeft}`);
                break;
            }

            if (status === S.HOST) {
                hostCalls++;
                const selector = refPvm.getExitArg();
                const subSel = Number(regs[10]);

                console.log(`  HC#${hostCalls} sel=${selector} subSel=${subSel} pc=${pc} r7=0x${regs[7].toString(16)} r8=0x${regs[8].toString(16)} r9=0x${regs[9].toString(16)} gasLeft=${gasLeft}`);

                if (selector === 1) { // FETCH
                    let data: Uint8Array | null = null;
                    if (subSel === 0) data = FETCH_CONFIG;
                    else if (subSel === 14) data = fetchOperands;

                    if (data) {
                        const dest = Number(regs[7] & 0xffffffffn);
                        const offset = Number(regs[8]);
                        const lenReq = Number(regs[9]);
                        const vLen = data.length;
                        const f = Math.min(offset, vLen);
                        const l = Math.min(Math.max(lenReq, 0), vLen - f);
                        if (l > 0) refPvm.setMemory(dest, data.subarray(f, f + l));
                        regs[7] = BigInt(vLen);
                    } else {
                        regs[7] = NONE;
                    }
                } else if (selector === 5) { // INFO
                    // Build 96-byte INFO struct for service 0
                    // GP B.6: E(a_c, E8(a_b, a_t, a_g, a_m, a_o), E4(a_i), E8(a_f), E4(a_r, a_a, a_p))
                    const infoBytes = new Uint8Array(96);
                    const toLE64 = (v: bigint, dst: Uint8Array, off: number) => { for (let i=0;i<8;i++) { dst[off+i]=Number((v>>BigInt(i*8))&0xffn); } };
                    const toLE32 = (v: number, dst: Uint8Array, off: number) => { for (let i=0;i<4;i++) { dst[off+i]=(v>>(i*8))&0xff; } };
                    // a_c — code hash (32 bytes)
                    const codeHashHex = 'd1b097b4410b3a63446d7c57d093972a9744fcd2d74f4a5e2ec163610e6d6327';
                    for (let i=0;i<32;i++) infoBytes[i]=parseInt(codeHashHex.slice(i*2,i*2+2),16);
                    toLE64(237257n, infoBytes, 32);           // a_b — balance
                    toLE64(137257n, infoBytes, 40);           // a_t — threshold balance
                    toLE64(10n, infoBytes, 48);               // a_g — accumulateMinGas
                    toLE64(10n, infoBytes, 56);               // a_m — onTransferMinGas
                    toLE64(137137n, infoBytes, 64);           // a_o — stored octets
                    toLE32(2, infoBytes, 72);                 // a_i — storage items
                    toLE64(0n, infoBytes, 76);                // a_f — free allowance
                    toLE32(0, infoBytes, 84);                 // a_r — creation slot
                    toLE32(0, infoBytes, 88);                 // a_a — last accumulation slot
                    toLE32(0, infoBytes, 92);                 // a_p — parent service ID

                    const dest = Number(regs[8] & 0xffffffffn);
                    const reqF = Number(regs[9]);
                    const reqL = Number(regs[10]);
                    const vLen = 96;
                    const f = Math.min(reqF, vLen);
                    const l = Math.min(Math.max(reqL, 0), vLen - f);
                    if (l > 0) refPvm.setMemory(dest, infoBytes.subarray(f, f + l));
                    regs[7] = 96n;
                } else if (selector === 100) { // LOG
                    regs[7] = (1n << 64n) - 2n; // WHAT
                } else if (selector === 21) { // EJECT
                    regs[7] = 0n; // OK
                } else {
                    regs[6] = 0n;
                    regs[7] = NONE;
                }
                writeRegs(refPvm, regs);
            }

            refPvm.nextStep();
            step++;
        }

        // Write trace to file for comparison with Jammy's JAM_DENSE_TRACE output
        fs.writeFileSync('/tmp/ref_pvm_trace.tsv', pcTrace.join('\n'));
        console.log(`\nWrote ${pcTrace.length} trace lines to /tmp/ref_pvm_trace.tsv`);

        const gasUsed = totalGas - refPvm.getGasLeft();
        console.log(`\n=== Reference PVM Summary ===`);
        console.log(`Total steps: ${step}, Host calls: ${hostCalls}, Gas used: ${gasUsed}`);
        console.log(`Expected gas: 14771`);
    });
});
