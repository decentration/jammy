import { concatAll } from "../../codecs";
import { hash } from "../../utils/crypto";

// Node encoders — MSB-first bit ordering per GP 0.7.2 Appendix D
//
// bits defined as MSB-first
// Branch (D.3): [0] ⌢ bits(l)_1... ⌢ bits(r)  — bit 0 (MSB) cleared
// Leaf embedded (D.4): [1,0] ⌢ bits(E1(|v|))_2... ⌢ bits(k) ⌢ bits(v) ⌢ [0,...]
// Leaf regular (D.4): [1,1,0,0,0,0,0,0] ⌢ bits(k) ⌢ bits(H(v))

export const encodeBranch = (l: Uint8Array, r: Uint8Array): Uint8Array => {
  if (l.length !== 32 || r.length !== 32) throw new Error("branch args");
  const head = l[0] & 0x7F;                                // clear MSB (bit 0 in MSB-first)
  return concatAll(new Uint8Array([head]), l.slice(1), r);  // 64 bytes
};

export const encodeLeaf = (key: Uint8Array, value: Uint8Array): Uint8Array => {
  if (key.length !== 32)  throw new Error("key len");
  if (value.length <= 32) {
    // Embedded leaf: head byte = [1,0,L5,L4,L3,L2,L1,L0] MSB-first
    // bit0(MSB)=1, bit1=0, bits2-7 = value length (6 bits)
    const head = 0x80 | (value.length & 0x3F);
    const pad = new Uint8Array(32 - value.length);
    return concatAll(new Uint8Array([head]), key.slice(0, 31), value, pad);
  }

  // Regular leaf: head byte = [1,1,0,0,0,0,0,0] MSB-first = 0xC0
  const head = 0xC0;
  return concatAll(new Uint8Array([head]), key.slice(0, 31), hash(value));
};