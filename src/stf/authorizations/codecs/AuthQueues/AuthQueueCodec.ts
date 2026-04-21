import { Codec } from "scale-ts";
import { toUint8Array } from "../../../../codecs";
import { AUTH_QUEUE_SIZE, CORES_COUNT } from "../../../../consts";

/**
 * AuthQueues codec for the full chapter: CORES_COUNT × AUTH_QUEUE_SIZE items, each 32 bytes.
 * GP: AuthQueues ::= SEQUENCE (SIZE(core-count)) OF AuthQueue
 *     AuthQueue  ::= SEQUENCE (SIZE(auth-queue-size)) OF AuthorizerHash
 */
const TOTAL_ITEMS = CORES_COUNT * AUTH_QUEUE_SIZE;

export const AuthQueueCodec: Codec<Uint8Array[]> = [
  // ENCODER
  (hashes: Uint8Array[]): Uint8Array => {
    if (hashes.length !== TOTAL_ITEMS) {
      throw new Error(
        `AuthQueues must have exactly ${TOTAL_ITEMS} items (${CORES_COUNT}×${AUTH_QUEUE_SIZE}), got ${hashes.length}`
      );
    }
    const out = new Uint8Array(TOTAL_ITEMS * 32);
    let offset = 0;
    for (let i = 0; i < TOTAL_ITEMS; i++) {
      const h = hashes[i];
      if (h.length !== 32) {
        throw new Error(`AuthQueues item #${i} is not 32 bytes`);
      }
      out.set(h, offset);
      offset += 32;
    }
    return out;
  },

  // DECODER
  (data: ArrayBuffer | Uint8Array | string): Uint8Array[] => {
    const uint8 = toUint8Array(data);
    const expectedLen = TOTAL_ITEMS * 32;
    if (uint8.length !== expectedLen) {
      throw new Error(
        `AuthQueues decode: expected ${expectedLen} bytes, got ${uint8.length}`
      );
    }
    const arr: Uint8Array[] = [];
    let offset = 0;
    for (let i = 0; i < TOTAL_ITEMS; i++) {
      arr.push(uint8.slice(offset, offset + 32));
      offset += 32;
    }
    return arr;
  },
] as unknown as Codec<Uint8Array[]>;

AuthQueueCodec.enc = AuthQueueCodec[0];
AuthQueueCodec.dec = AuthQueueCodec[1];