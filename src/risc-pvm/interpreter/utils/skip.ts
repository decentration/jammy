/**
 * (A.3) Calculates the number of bytes to skip from current instruction to next instruction opcode,
 * minus one, capped at 24.
 *
 * @param pc - Current instruction's opcode index
 * @param opcodeBits - Boolean array where each entry indicates whether the byte is an opcode (`true`) or an operand (`false`).
 */
export function skip(pc: number, opcodeBits: boolean[]): number {
  // Bytes past the end of the bitmask are treated as opcodes (the spec pads with 1s),
  // so an out-of-range index counts as "found". Inline bounds-check avoids allocating
  // a padded copy of the whole bitmask on every instruction (hot path).
  const n = opcodeBits.length;
  for (let j = 0; j < 24; j++) {
    const idx = pc + 1 + j;
    if (idx >= n || opcodeBits[idx]) {
      return j; // Found next opcode (or ran past the end), return distance
    }
  }
  return 24; // cap it at 24
}
