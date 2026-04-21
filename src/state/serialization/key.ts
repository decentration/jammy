import { u32 } from 'scale-ts';

/* 
 * We want to identify one of the 3 constructor forms, and then produce the 
 * corresponding Uint8Array. The constructor forms are:
 *   - C1(i)     - makeStateKey(chapter: number): Uint8Array
 *   - C2(i, s)  - makeStateKey(chapter: number, serviceIndex: number): Uint8Array  
 *   - C3(s, h)  - makeStateKey(serviceIndex: Uint8Array, hashHead: Uint8Array): Uint8Array
*/
export function makeStateKey(
    arg1: number | Uint8Array,
    arg2?: number | Uint8Array
  ): Uint8Array {
    // GP D.1: state keys are 31 bytes (B31)
    const out = new Uint8Array(31);

    if (typeof arg1 === 'number') {
      out[0] = arg1 & 0xff;

      if (typeof arg2 === 'number') {
        // C2(i, s): [i, n0, 0, n1, 0, n2, 0, n3, 0, 0...]
        const n = u32.enc(arg2);
        out.set([n[0], 0, n[1], 0, n[2], 0, n[3]], 1);
      }

      // Else, it's C1(i), already set correctly above.
      return out;
    }

      // C3(s, h): [n0, a0, n1, a1, n2, a2, n3, a3, a4, ..., a26]
      // where n = E4(s), a = H(h)  — GP D.1
      // Service index bytes INTERLEAVED with hash bytes in first 8 positions
      if (arg2 instanceof Uint8Array) {
        const s = arg1.slice(0, 4);     // n = E4(s), 4 bytes
        const a = arg2.slice(0, 27);    // a = H(h), 27 bytes

        // Interleave: positions 0,2,4,6 = svc; positions 1,3,5,7 = hash
        out[0] = s[0]; out[1] = a[0];
        out[2] = s[1]; out[3] = a[1];
        out[4] = s[2]; out[5] = a[2];
        out[6] = s[3]; out[7] = a[3];
        // Remaining hash bytes a4..a26 at positions 8..30
        out.set(a.subarray(4), 8);

      } else {
        throw new Error('makeStateKey arg2 must be a Uint8Array for C3(s, h)');
      }

      return out;
  }