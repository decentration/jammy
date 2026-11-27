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

  try {
    const ringKeysBuf = new Uint8Array(Buffer.from(ringKeysStr + "\0", "utf-8"));
    const srsPathBuf  = new Uint8Array(Buffer.from(srsPath + "\0", "utf8"));
    const outLenBuf = new Int32Array(1);

    const ptrOut = symbols.ring_vrf_ffi_aggregator(
      ringKeysBuf,
      ringSize,
      srsPathBuf,
      ptr(outLenBuf)
    );
    if (!ptrOut) throw new Error("aggregator returned null pointer");

    const length = outLenBuf[0];
    const abuf = toArrayBuffer(ptrOut, 0, length);
    const finalBytes = new Uint8Array(abuf.slice(0, length));
    symbols.ring_vrf_ffi_free(ptrOut, length);
    return finalBytes;
  } catch {
    // Fallback: use CLI binary (for Node/Jest where bun:ffi is mocked)
    const { execSync } = require('child_process');
    const path = require('path');
    const binPath = path.join(__dirname, '../../../ring-vrf/target/release/ring-vrf-aggregator');
    const input = `${ringKeysStr} ${ringSize} ${srsPath}`;
    const out = execSync(`echo "${input}" | ${binPath}`, { encoding: 'utf-8' });
    // The binary prints debug lines (e.g. "hex_str: ...", "Ok, parsed as: ...") before the
    // result. Extract the LAST pure-hex line (the 144-byte ring root); parsing the whole
    // output as hex would fail on the debug text and return an empty buffer.
    const hexLines = out.split('\n').map(l => l.trim()).filter(l => /^[0-9a-fA-F]+$/.test(l) && l.length >= 200);
    const result = hexLines.length > 0 ? hexLines[hexLines.length - 1] : out.trim();
    return Uint8Array.from(Buffer.from(result, 'hex'));
  }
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
  const ringKeysBuf = new Uint8Array(Buffer.from(ringKeys + "\0", "utf-8"));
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
  try {
    const ringKeysBuf = new Uint8Array(Buffer.from(ringKeys + "\0", "utf-8"));
    const srsBuf      = new Uint8Array(Buffer.from(srsPath + "\0", "utf-8"));
    const outVrfBuf = new Uint8Array(32);
    const ret = symbols.ring_vrf_ffi_verify(
      ringKeysBuf,
      ringSize,
      srsBuf,
      inputData,   inputData.length,
      auxData,     auxData.length,
      signature,   signature.length,
      outVrfBuf
    );
    return { ok: (ret === 1), vrfOutput: outVrfBuf };
  } catch {
    // Fallback: use CLI binary (for Node/Jest where bun:ffi is mocked)
    const { execSync } = require('child_process');
    const path = require('path');
    const binPath = path.join(__dirname, '../../../ring-vrf/target/release/ring-vrf-verify');
    const inputHex = Buffer.from(inputData).toString('hex');
    const auxHex = auxData.length > 0 ? Buffer.from(auxData).toString('hex') : '';
    const sigHex = Buffer.from(signature).toString('hex');
    const stdin = `${ringKeys}\n${ringSize}\n${srsPath}\n${inputHex}\n${auxHex}\n${sigHex}\n`;
    const out = execSync(`printf '%s' "${stdin}" | ${binPath}`, { encoding: 'utf-8' });
    // The shared ring-vrf lib prints debug lines (e.g. "hex_str:", "Ok, parsed as:") during key
    // parsing, so the "ok <hex>"/"err" result is NOT necessarily the first line. Scan for it.
    const okLine = out.split('\n').map(l => l.trim()).find(l => l.startsWith('ok '));
    if (okLine) {
      return { ok: true, vrfOutput: Uint8Array.from(Buffer.from(okLine.slice(3), 'hex')) };
    }
    return { ok: false, vrfOutput: new Uint8Array(32) };
  }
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
