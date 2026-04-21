// MSB-first bit accessor per GP 0.7.2 section 3.7.3 and Appendix D.5:
// bits(B) denotes the sequence of bits, ordered with the most significant first
export const bit = (key: Uint8Array, i: number): boolean => {
    return (key[i >>> 3] >>> (7 - (i & 7)) & 1) !== 0;
}
