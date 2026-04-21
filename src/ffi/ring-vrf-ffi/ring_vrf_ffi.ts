import { dlopen, FFIType, ptr, toArrayBuffer, suffix } from "bun:ffi";
import { existsSync } from "fs";

const libPath = "./ring-vrf/target/aarch64-apple-darwin/release/libmy_ring_vrf.dylib";
const srsPathStr = "./ring-vrf/data/zcash-srs-2-11-uncompressed.bin";

console.log("Loading library from:", libPath, existsSync(libPath) ? "(found)" : "(missing)");

const {
  symbols,
  close
} = dlopen(libPath, {
  // aggregator 
  ring_vrf_ffi_aggregator: {
    returns: FFIType.ptr,
    args: ["buffer", "i32", "buffer", "ptr"],
  },
  // sign 
  ring_vrf_ffi_sign: {
    returns: FFIType.ptr,
    args: [
      "buffer",            // secretHex
      "buffer",            // ringKeys
      "i32",               // ringSize
      "buffer",            // srsPath
      "buffer", "i32",     // inputData + length
      "buffer", "i32",     // auxData + length
      "i32",               // signerIdx
      "ptr"                // outLen
    ]
  },
  // verify
  ring_vrf_ffi_verify: {
    returns: FFIType.i32,
    args: [
      "buffer", "i32", "buffer",
      "buffer","i32",
      "buffer","i32",
      "buffer","i32",
      "buffer" // outVrf(32)
    ]
  },
  // Extract IETF VRF output (Y) from 96-byte Bandersnatch signature
  ring_vrf_ffi_ietf_output: {
    returns: FFIType.i32,
    args: ["buffer", "i32", "buffer"],
  },
  // free => free(pointer, int)
  ring_vrf_ffi_free: {
    returns: FFIType.void,
    args: ["ptr", "i32"],
  },
});


// aggregator wrapper
export function aggregator(ringKeys: string | string[], ringSize: number, srsPath: string): Uint8Array {

  let ringKeysStr = typeof ringKeys === 'string'
    ? ringKeys
    : ringKeys.join("");

    console.log("ringKeysStr in aggregator", ringKeysStr);

  // 1) Build null-terminated buffers for ringKeys + srsPath
  const ringKeysBuf = new Uint8Array(Buffer.from(ringKeysStr, "utf-8"));
  const srsPathBuf  = new Uint8Array(Buffer.from(srsPath + "\0", "utf8"));

  // out_len as int*
  const outLenBuf = new Int32Array(1);

  console.log("out length buffer", outLenBuf);  

  console.log("ringKeysBuf", ringKeysBuf);


  // 2) call aggregator
  const ptrOut = symbols.ring_vrf_ffi_aggregator(
    ringKeysBuf,
    ringSize,
    srsPathBuf,
    ptr(outLenBuf)
  );
  if (!ptrOut) throw new Error("aggregator returned null pointer");

  // read length
  const length = outLenBuf[0];
  // read pointer => array buffer
  const abuf = toArrayBuffer(ptrOut, 0, length);
  const finalBytes = new Uint8Array(abuf.slice(0, length));

  // 3) free pointer
  symbols.ring_vrf_ffi_free(ptrOut, length);
console.log("finalBytes", finalBytes);
  return finalBytes;
}

/** sign wrapper */
export function ringVrfSign(
  secretHex: string,
  ringKeys: string,
  ringSize: number,
  srsPath: string,
  inputData: Uint8Array,
  auxData: Uint8Array,
  signerIdx: number
): Uint8Array {
  // 1) Convert strings => null-terminated buffers
  const secretBuf   = new Uint8Array(Buffer.from(secretHex + "\0", "utf-8"));
  const ringKeysBuf = new Uint8Array(Buffer.from(ringKeys, "utf-8"));
  const srsBuf      = new Uint8Array(Buffer.from(srsPath + "\0", "utf-8"));

  const outLenBuf = new Int32Array(1);

  // 2) call sign
  const ptrOut = symbols.ring_vrf_ffi_sign(
    secretBuf,   // secret
    ringKeysBuf, // ring keys
    ringSize,
    srsBuf,      // srs
    inputData, inputData.length, // input data
    auxData,   auxData.length,   // aux data
    signerIdx,
    ptr(outLenBuf)
  );
  if (!ptrOut) throw new Error("sign returned null pointer");

  const length = outLenBuf[0];
  const abuf = toArrayBuffer(ptrOut, 0, length);
  const finalBytes = new Uint8Array(abuf.slice(0, length));

  // 3) free pointer
  symbols.ring_vrf_ffi_free(ptrOut, length);

  return finalBytes;
}

/** verify wrapper => returns { ok, vrfOutput(32) } */
export function ringVrfVerify(
  ringKeys: string,
  ringSize: number,
  srsPath: string,
  inputData: Uint8Array,
  auxData: Uint8Array,
  signature: Uint8Array
): { ok: boolean; vrfOutput: Uint8Array } {
  const ringKeysBuf = new Uint8Array(Buffer.from(ringKeys, "utf-8"));
  const srsBuf      = new Uint8Array(Buffer.from(srsPath + "\0", "utf-8"));

  // store the VRF output in a 32-byte buffer
  const outVrfBuf = new Uint8Array(32);

  // call verify
  const ret = symbols.ring_vrf_ffi_verify(
    ringKeysBuf,
    ringSize,
    srsBuf,
    inputData,   inputData.length,
    auxData,     auxData.length,
    signature,   signature.length,
    outVrfBuf
  );
  const ok = (ret === 1);

  return { ok, vrfOutput: outVrfBuf };
}

/**
 * Extract VRF output Y(sig) from a 96-byte IETF Bandersnatch VRF signature.
 * Uses Bun FFI when available, falls back to CLI binary under Node/Jest.
 */
export function ietfVrfOutput(signature: Uint8Array): Uint8Array {
  try {
    const outVrfBuf = new Uint8Array(32);
    const ret = symbols.ring_vrf_ffi_ietf_output(
      signature,
      signature.length,
      outVrfBuf
    );
    if (ret !== 1) {
      throw new Error("FFI call returned failure");
    }
    return outVrfBuf;
  } catch {
    // Fallback: use CLI binary (for Node/Jest where bun:ffi is mocked)
    const { execSync } = require('child_process');
    const hexIn = Buffer.from(signature).toString('hex');
    const path = require('path');
    const binPath = path.join(__dirname, '../../../ring-vrf/target/release/vrf-output');
    const result = execSync(`echo ${hexIn} | ${binPath}`, { encoding: 'utf-8' }).trim();
    return Uint8Array.from(Buffer.from(result, 'hex'));
  }
}

// CLI entrypoint removed — was using import.meta.main (Bun-only, breaks CJS/Jest).
// To test aggregator manually, call aggregator() directly from a Bun script.
