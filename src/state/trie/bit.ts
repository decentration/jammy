// MSB-first bit accessor per GP definition:
// "bits(B) denotes the sequence of bits, ordered with the most significant first"
// GP example: bits([160, 0]) = [1, 0, 1, 0, 0, ...]  (160 = 0xA0 = 10100000)
export const bit = (key: Uint8Array, i: number): boolean => {
    return (key[i >>> 3] >>> (7 - (i & 7)) & 1) !== 0;
}