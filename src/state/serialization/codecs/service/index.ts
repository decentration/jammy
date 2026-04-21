import { Struct, Bytes, u64, u32, Codec } from "scale-ts";
import { VarLenBytesCodec, concatAll, toUint8Array } from "../../../../codecs";
import { PairListCodec } from "../PairListCodec";


export interface ServiceAccount {
  header : ServiceAccountHeader;
  data   : ServiceInnerData;
  // Raw C3 trie entries from deserialization — keys already contain H(h).
  // When present, serializeState emits these directly instead of re-hashing.
  _rawC3?: [Uint8Array, Uint8Array][];
}

export interface ServiceInnerData {
  storage   : [Uint8Array, Uint8Array][];  // key-value
  preimages : [Uint8Array, Uint8Array][];  // hash-blob
  lookup    : [number    , Uint8Array][];  // idx-root
}


// GP 9.3 + D.2: Full service account header (C2 value).
// Encoding: E(0, c, E8(b, g, m, o, f), E4(i, r, a, p))
// = 1 + 32 + 5×8 + 4×4 = 89 bytes
 
export interface ServiceAccountHeader {
  code_hash: Uint8Array;           // c — Bytes(32)
  balance: bigint;                 // b — u64
  min_item_gas: bigint;            // g — u64
  min_memo_gas: bigint;            // m — u64
  storage_offset: bigint;          // o — u64 (gratis storage offset f in GP)
  footprint: bigint;               // f — u64
  items: number;                   // i — u32
  creation_slot: number;           // r — u32
  accumulation_slot: number;       // a — u32
  parent_service: number;          // p — u32
}


// 32 byte key => arbitrary-length value
export const StoragePairListCodec   = PairListCodec(Bytes(32), VarLenBytesCodec);
// 32 byte preimage-hash => blob
export const PreimagePairListCodec  = PairListCodec(Bytes(32), VarLenBytesCodec);
// u32 lookup-index => 32byte root
export const LookupPairListCodec    = PairListCodec(u32, Bytes(32));

export const ServiceInnerDataCodec: Codec<ServiceInnerData> = Struct({
  storage   : StoragePairListCodec,
  preimages : PreimagePairListCodec,
  lookup    : LookupPairListCodec,
});


// GP D.2: C(255, s) -> E(0, c, E8(b, g, m, o, f), E4(i, r, a, p))
// Total: 1 + 32 + 40 + 16 = 89 bytes
export const ServiceAccountHeaderCodec: Codec<ServiceAccountHeader> = [
  // ENCODER
  (h: ServiceAccountHeader): Uint8Array => {
    const out = new Uint8Array(89);
    const dv = new DataView(out.buffer);
    let offset = 0;

    // version byte = 0
    out[offset++] = 0;

    // code_hash (32 bytes)
    out.set(h.code_hash, offset);
    offset += 32;

    // E8(b, g, m, o, f) — 5 x u64 LE
    dv.setBigUint64(offset, h.balance, true); offset += 8;
    dv.setBigUint64(offset, h.min_item_gas, true); offset += 8;
    dv.setBigUint64(offset, h.min_memo_gas, true); offset += 8;
    dv.setBigUint64(offset, h.storage_offset, true); offset += 8;
    dv.setBigUint64(offset, h.footprint, true); offset += 8;

    // E4(i, r, a, p) — 4 x u32 LE
    dv.setUint32(offset, h.items, true); offset += 4;
    dv.setUint32(offset, h.creation_slot, true); offset += 4;
    dv.setUint32(offset, h.accumulation_slot, true); offset += 4;
    dv.setUint32(offset, h.parent_service, true); offset += 4;
    if (h.accumulation_slot !== 0 || h.creation_slot !== 0) {
      console.log(`[SvcHeaderEnc] items=${h.items} creation=${h.creation_slot} accum=${h.accumulation_slot} parent=${h.parent_service}`);
      console.log(`[SvcHeaderEnc] out[73..89]=`, Array.from(out.slice(73, 89)).map(b => b.toString(16).padStart(2,'0')).join(' '));
    }

    return out;
  },

  // DECODER
  (data: ArrayBuffer | Uint8Array | string): ServiceAccountHeader => {
    const uint8 = toUint8Array(data);
    const dv = new DataView(uint8.buffer, uint8.byteOffset);
    let offset = 0;

    // version byte
    const _version = uint8[offset++];

    // code_hash (32 bytes)
    const code_hash = uint8.slice(offset, offset + 32);
    offset += 32;

    // E8(b, g, m, o, f) — 5 x u64 LE
    const balance = dv.getBigUint64(offset, true); offset += 8;
    const min_item_gas = dv.getBigUint64(offset, true); offset += 8;
    const min_memo_gas = dv.getBigUint64(offset, true); offset += 8;
    const storage_offset = dv.getBigUint64(offset, true); offset += 8;
    const footprint = dv.getBigUint64(offset, true); offset += 8;

    // E4(i, r, a, p) — 4 × u32 LE
    const items = dv.getUint32(offset, true); offset += 4;
    const creation_slot = dv.getUint32(offset, true); offset += 4;
    const accumulation_slot = dv.getUint32(offset, true); offset += 4;
    const parent_service = dv.getUint32(offset, true); offset += 4;

    return {
      code_hash, balance,
      min_item_gas, min_memo_gas,
      storage_offset, footprint,
      items, creation_slot, accumulation_slot, parent_service,
    };
  },
] as unknown as Codec<ServiceAccountHeader>;

ServiceAccountHeaderCodec.enc = ServiceAccountHeaderCodec[0];
ServiceAccountHeaderCodec.dec = ServiceAccountHeaderCodec[1];


export const ServiceAccountCodec: Codec<ServiceAccount> = Struct({
  header: ServiceAccountHeaderCodec,
  data  : ServiceInnerDataCodec,
});
