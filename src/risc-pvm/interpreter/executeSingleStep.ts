import { GAS_PER_INSTRUCTION } from "./consts";
import { decodeInstruction } from "./instructions/decodeInstruction";
import { instructionHandlers } from "./instructions/instructionHandlers";
import { ExitReasonType, InterpreterState } from "./types";



/* Executes a single step in the interpreter.
 * This function decodes the instruction at the current program counter (pc),
  * looks up the corresponding execution handler, and executes it.

  
  * @param state - The current interpreter state.
  * @return The updated interpreter state after executing the step.
 */
export function executeSingleStep(state: InterpreterState): InterpreterState {
  if (state.exit?.type !== ExitReasonType.Continue) return state; // Explicit enum comparison
  if (state.gas < 0n) return { ...state, exit: { type: ExitReasonType.OutOfGas } }




  // const opcode = state.code[state.pc];
  // const skipLength = skip(state.pc, state.opcodeMaskBits);
  // const operands = Array.from(state.code.slice(state.pc + 1, state.pc + 1 + skipLength));
  const instr = decodeInstruction(state.code, state.pc, state.opcodeMaskBits);  



  const handler = instructionHandlers[instr.opcode];
  if (!handler) {
    console.log("Unknown opcode at pc:", state.pc, "opcode:", instr.opcode);
    const gas = state.gas - GAS_PER_INSTRUCTION; // TODO, produce a test and check against current tests. 
    return { ...state, gas, exit: { type: ExitReasonType.Panic } }; // unknown opcode
  }

  // --- Charge base gas for this instruction ---
  let gasAfterBase = state.gas - GAS_PER_INSTRUCTION;
  if (gasAfterBase < 0n) {
    const next: InterpreterState = {
      ...state,
      gas: 0n,
      exit: { type: ExitReasonType.OutOfGas },
    };
    


    return next;
  }

  const stateForHandler: InterpreterState = {
    ...state,
    gas: gasAfterBase,
  };

  // Capture pre-state for validation if enabled
  const operands = instr.operands ?? [];
  

  const newState = handler(stateForHandler, operands);

  if (process.env.JAM_DEBUG_PANIC === "1" && newState.exit?.type === ExitReasonType.Panic) {
    console.log(`[panic] pc=${state.pc} opcode=${instr.opcode} type=${instr.type} operands=[${operands}] detail=${JSON.stringify(newState.exit.detail)} regs7-12=[${state.registers.slice(7,13).map(r=>r.toString(16)).join(',')}]`);
  }

  if (newState.exit?.type === ExitReasonType.HostCall && instr.length !== undefined) {
    newState.exit.detail = instr.length;
  }



  if (!newState.exit) {
    newState.exit = { type: ExitReasonType.Continue };
  }

  // Normalize OutOfGas if gas went <= 0 while still "continuing".
  if (newState.gas < 0n && newState.exit.type === ExitReasonType.Continue) {
    newState.gas = 0n;
    newState.exit = { type: ExitReasonType.OutOfGas };
  }


  return newState;
}
