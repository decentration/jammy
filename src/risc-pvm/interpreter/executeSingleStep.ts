import { GAS_PER_INSTRUCTION } from "./consts";
import { decodeInstruction } from "./instructions/decodeInstruction";
import { instructionHandlers } from "./instructions/instructionHandlers";
import { Opcodes } from "./instructions/opcodes";
import { ExitReason, ExitReasonType, InterpreterState } from "./types";
import { skip } from "./utils/skip";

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




/* Executes a single step in the interpreter.
 * This function decodes the instruction at the current program counter (pc),
  * looks up the corresponding execution handler, and executes it.

  
  * @param state - The current interpreter state.
  * @return The updated interpreter state after executing the step.
 */
export function executeSingleStep(state: InterpreterState): InterpreterState {
    console.log("=== executeSingleStep ===");

    if (state.exit?.type !== ExitReasonType.Continue) return state; // Explicit enum comparison
    if (state.gas <= 0n) return { ...state, exit: { type: ExitReasonType.OutOfGas } }
  
    // --- DEBUG: before decode/exec ---
    // Only prints when env var is set
    const DBG = process.env.JAM_DEBUG_VM === "1";

    

    // const opcode = state.code[state.pc];
    // const skipLength = skip(state.pc, state.opcodeMaskBits);
    // const operands = Array.from(state.code.slice(state.pc + 1, state.pc + 1 + skipLength));
    const instr = decodeInstruction(state.code, state.pc, state.opcodeMaskBits);

    const bits = state.opcodeMaskBits as unknown as boolean[];
    if (bits && bits[state.pc] === false) {
      console.error("[vm] decode at non-opcode boundary", { pc: state.pc });
      return { ...state, exit: { type: ExitReasonType.Panic, detail: "decode-non-opcode" } };
    }

    if (DBG) {
      const opsLen = instr.operands ? instr.operands.length : 0;
      console.log(`[step] pc=${state.pc} op=${instr.opcode} ops=${opsLen} gas=${state.gas.toString()}`);
    }

    if (instr.opcode === Opcodes.load_imm_jump) {
      // best-effort raw bytes around pc (16 is plenty for this instruction)
      const raw = Array.from(state.code.slice(state.pc, state.pc + 16));
      // if your decodeInstruction exposes byteLength, use it; otherwise estimate via skip
      const approxLen = (instr as any).byteLength ?? (1 + skip(state.pc, state.opcodeMaskBits));
      console.log("[DISPATCH 80] pre-call", {
        pc: state.pc,
        opcode: instr.opcode,
        mode: state.code[state.pc + 1],
        operands: instr.operands,            // <- what will be passed to the handler
        approxLen,
        raw,
        hasHandler: !!instructionHandlers[instr.opcode],
        handlerName: instructionHandlers[instr.opcode]?.name,
      });
    }

    
    const handler = instructionHandlers[instr.opcode];
    if (!handler) {
      console.log("Unknown opcode at pc:", state.pc, "opcode:", instr.opcode);
      const gas = state.gas - GAS_PER_INSTRUCTION; // TODO, produce a test and check against current tests. 
      return { ...state, gas, exit: { type: ExitReasonType.Panic } }; // unknown opcode
    }
  
  // --- Charge base gas for this instruction ---
  let gasAfterBase = state.gas - GAS_PER_INSTRUCTION;
  if (gasAfterBase <= 0n) {
    const next: InterpreterState = {
      ...state,
      gas: 0n,
      exit: { type: ExitReasonType.OutOfGas },
    };
    if (DBG) {
      console.log(
        `[step→] OutOfGas after base charge, pc=${state.pc} gasStart=${state.gas.toString()}`,
      );
    }
    if (DBG) {
      console.log(
        `[step→] exit=${stringifyExit(next.exit)} gas=${next.gas.toString()} pc=${next.pc}`,
      );
    }

    
    return next;
  }

    const stateForHandler: InterpreterState = {
      ...state,
      gas: gasAfterBase,
    };


    const newState = handler(stateForHandler, instr.operands ?? []);

    if (!newState.exit) {
      newState.exit = { type: ExitReasonType.Continue };
    }

      // Normalize OutOfGas if gas went <= 0 while still "continuing".
    if (newState.gas <= 0n && newState.exit.type === ExitReasonType.Continue) {
      newState.gas = 0n;
      newState.exit = { type: ExitReasonType.OutOfGas };
    }

    if (DBG) {
      console.log(
        `[step→] exit=${stringifyExit(newState.exit)} gas=${newState.gas.toString()} pc=${newState.pc}`,
      );
    }
  
    return newState;
  }
  