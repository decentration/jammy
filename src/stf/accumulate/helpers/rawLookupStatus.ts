import { u32 } from "scale-ts";
import { concatAll } from "../../../codecs";
import { hash } from "../../../utils/crypto";

// Fuzzer raw-C3 path: a_l of an account loaded from raw keyvals lives only in its raw trie
// entries, key C3(s, H(E4(z) ⌢ h)), value E(↕[E4(t)]) (GP D.1/D.2). Inserts and updates
// committed this block go to preimage_requests (the typed d_l, consulted first); a committed
// forget-expunge is only recorded in _deletedPreimageKeys, so the raw value is stale then.

export function rawLookupDeleted(data: any, h32: Uint8Array, z: number): boolean {
  const deleted = (data?._deletedPreimageKeys ?? []) as Array<{ hash: Uint8Array; z: number }>;
  return deleted.some(d => d.z === z && Buffer.compare(d.hash.subarray(0, 32), h32.subarray(0, 32)) === 0);
}

export function rawLookupStatus(data: any, h32: Uint8Array, z: number): number[] | undefined {
  if (rawLookupDeleted(data, h32, z)) return undefined;
  const raw: [Uint8Array, Uint8Array][] = data?._rawC3 ?? [];
  const hh = hash(concatAll(u32.enc(z >>> 0), h32.subarray(0, 32)));
  for (const [k, val] of raw) {
    if (k[1] !== hh[0] || k[3] !== hh[1] || k[5] !== hh[2] || k[7] !== hh[3]) continue;
    if (Buffer.compare(k.subarray(8, 31), hh.subarray(4, 27)) !== 0) continue;
    const count = val[0] ?? 0;
    const ts: number[] = [];
    for (let i = 0; i < count && 1 + i * 4 + 4 <= val.length; i++) {
      const off = 1 + i * 4;
      ts.push((val[off] | (val[off + 1] << 8) | (val[off + 2] << 16) | (val[off + 3] << 24)) >>> 0);
    }
    return ts;
  }
  return undefined;
}
