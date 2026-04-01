import { concatAll, decodeProtocolInt, encodeProtocolInt } from "../../codecs";

export interface DeconstructedBlob {
  jumpTable: Uint8Array;        // Ez(j)
  jumpEntryLength: number;      // z 
  instructionData: Uint8Array;  // E (c)
  jumpEntries: Uint8Array[];    // Ez(j) split by index
  opcodeBitmask: Uint8Array;    // E(k) 
}
/* deblob extracts key fields from the blob. 
 * first we need to get the blob check the first byte to see the number decode it into decimal then we 
 * skip the next amount of bytes and extract the blob without the metadata. 
 * (A.2) in A.1. 
 * E(|j|) jump table has length x byte.
 * E1(z) each jump index is    y bytes 
 * E(|c|) instruction stream of length z bytes.
 * Ez(j) 1 jump entry (x bytes)
 * E(k)
 * |k| is opcode bitmask, 
 * |c| is the instruction data of opcodes and operands,
 * |k| is |c| because every byte of |k| represents whether |c| is an opcode `1` or an operand `0`. 
 * deblob is a concatenation of six parts 
 * 
*/
export function deblob(wholeBlob: Uint8Array): DeconstructedBlob {

  try {
    return parseRawBlob(wholeBlob);
  } catch (e1) {
    try {
      if (process.env.JAM_DEBUG_VM === "1") {
        console.log("deblob: retrying after deblobMetadata");
      }
      const { blob } = deblobMetadata(wholeBlob);
      return parseRawBlob(blob);
    } catch (e2) {
      throw e1;
    }
  }
}

function parseRawBlob(blob: Uint8Array): DeconstructedBlob {
  if (process.env.JAM_DEBUG_VM === "1") {
    console.log("deblob: wholeBlob", blob);
  }
  // const { blob: blob } = deblobMetadata(blob);

  let offset = 0;

  // 1) Jump table length: E(|j|)
  const { value: jCount, bytesRead: jtLenBytes } = decodeProtocolInt(blob.slice(offset));
  offset += jtLenBytes;
  const jumpTableLength = Number(jCount);


  if (!Number.isSafeInteger(jumpTableLength) || jumpTableLength < 0) {
    throw new Error(`Invalid jump table length: ${jumpTableLength}`);
  }

  // const jumpTable = blob.slice(offset, offset + Number(jumpTableLength));
  // offset += Number(jumpTableLength);

  // 2) Jump index size (z): E1(z), single byte length
  if (blob.length <= offset) {
    throw new Error('Blob too short for jump index size');
  }
  const jumpEntryLength = blob[offset++]; // we need to move offset after reading it 
  // Only validate z if there are actually jump entries (|j| > 0)
  if (jumpTableLength > 0 && (jumpEntryLength < 1 || jumpEntryLength > 4)) {
    throw new Error(`Invalid jump index size: ${jumpEntryLength}. Must be 1-4 bytes.`);
  }


  // 3) Instruction data size: E(|c|)
  const { value: cLen, bytesRead: idLenBytes } = decodeProtocolInt(blob.slice(offset));
  offset += idLenBytes;
  const instructionLength = Number(cLen);

  if (!Number.isSafeInteger(instructionLength) || instructionLength < 0) {
    throw new Error(`Invalid instruction length: ${instructionLength}`);
  }


  // 4) jump entries Ez(j): array of entries, each entry z bytes
  const jumpEntries: Uint8Array[] = [];
  const jumpEntriesTotalBytes = jumpTableLength * jumpEntryLength;

  if (blob.length < offset + jumpEntriesTotalBytes) {
    throw new Error('Blob too short for jump entries');
  }

  for (let i = 0; i < jumpTableLength; i++) {
    const entry = blob.slice(offset, offset + jumpEntryLength);
    jumpEntries.push(entry);
    offset += jumpEntryLength;
  }

  const jumpTable = concatAll(...jumpEntries);

  if (blob.length < offset + instructionLength) {
    throw new Error('Blob too short for instruction data');
  }

  // 5) Instruction data bytes: E(c) 
  const instructionData = blob.slice(offset, offset + instructionLength);
  offset += instructionLength;

  // 5) Opcode-bitmask  E(k)  (implicit length = ceil(|c|/8))
  const maskLen = Math.ceil((instructionLength) / 8);
  if (blob.length < offset + maskLen) {
    throw new Error("Blob too short for opcode bit-mask");
  }

  const opcodeBitmask = blob.slice(offset, offset + maskLen);
  const bitmaskStart = offset;
  offset += maskLen;

  if (process.env.DEBUG_BITMASK) {
    console.log(`[deblob] blob.length=${blob.length} jCount=${jumpTableLength} z=${jumpEntryLength} instrLen=${instructionLength} bitmaskStart=${bitmaskStart} bitmaskByte12856=0x${opcodeBitmask[12856]?.toString(16).padStart(2,'0')} @ fileOff=${bitmaskStart+12856}`);
  }

  // Ensure no trailing unexpected data
  if (offset !== blob.length) {
    throw new Error(`Unexpected trailing data (offset=${offset}, length=${blob.length})`);
  }

  return {
    jumpTable,
    jumpEntryLength,
    instructionData,
    jumpEntries,
    opcodeBitmask,
  };
}


export function deblobMetadata(blob: Uint8Array): {
  metadata: Uint8Array;
  blob: Uint8Array;
} {
  // console.log("deblobMetadata: blob", blob);
  if (blob.length < 1) throw new Error("Blob is too short");

  const metadataLength = blob[0]; // first byte is the metadata length
  // decode the byte into decimal
  if (metadataLength < 1 || metadataLength > 255) {
    throw new Error("Invalid metadata length");
  }
  if (blob.length < metadataLength + 1) {
    throw new Error("Blob is too short for the given metadata length");
  }
  // return metadata without prefix byte and blob without metadata
  return {
    metadata: blob.slice(1, metadataLength + 1),
    blob: blob.slice(metadataLength + 1),
  };
}


/* 
*  Helper that builds a minimal-valid program blob for testing.
*/
export function buildBlob({
  meta,
  // jumpTbl, // raw bytes of jump table
  z,
  instr,
  jumpEntries,
  bitmaskBits,
}: {
  meta: Uint8Array;
  // jumpTbl: Uint8Array; // deprecated
  z: 1 | 2 | 3 | 4;
  instr: Uint8Array;
  jumpEntries: Uint8Array[];
  bitmaskBits: Uint8Array;
}): Uint8Array {

  // if (jumpEntries.length !== jumpTbl.length) throw new Error(`jumpEntries.length (${jumpEntries.length}) != |j| (${jumpTbl.length})`);

  for (const e of jumpEntries) {
    console.log("e.length and z", e.length, z);
    if (e.length !== z) throw new Error(`every Ez(j) entry must be ${z}-byte(s)`);
  }

  if (![1, 2, 3, 4].includes(z)) throw new Error(`Invalid jump index size: ${z}. Must be 1, 2, or 4 bytes.`);
  const needMask = Math.ceil(instr.length / 8);
  console.log("bitmaskBits.length and needMask", bitmaskBits.length, needMask);
  if (bitmaskBits.length !== needMask) throw new Error(`bit-mask length ${bitmaskBits.length} != ceil(|c|/8) = ${needMask}`);

  const parts: Uint8Array[] = [];

  parts.push(new Uint8Array([meta.length]));
  parts.push(meta);

  // A.2 
  parts.push(encodeProtocolInt(jumpEntries.length)); // E(|j|)
  // parts.push(jumpTbl);
  parts.push(new Uint8Array([z]));               // E1(z)
  parts.push(encodeProtocolInt(instr.length));   // E(|c|) 
  for (const je of jumpEntries) parts.push(je); // Ez(j)
  parts.push(instr);                             // E(c)

  // const needed = Math.ceil(instr.length / 8); // bit-mask k – raw, length must be ceil(|c|/8)
  // if (bitmaskBits.length !== needed)
  //   throw new Error(`bitmask length issue: expected ${needed} but got ${bitmaskBits.length}`);

  parts.push(bitmaskBits);                     // E(k)

  return concatAll(...parts);
}