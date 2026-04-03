/**
 * Fuzz-v1 Protocol Message Codec
 *
 * Wire format: 4-byte LE length prefix + JAM-codec-encoded message body.
 * Message body starts with a variant tag byte:
 *   0x00 = PeerInfo
 *   0x01 = Initialize
 *   0x02 = StateRoot
 *   0x03 = ImportBlock
 *   0x04 = GetState
 *   0x05 = State (full KV dump)
 *   0xFF = Error
 *
 * All variable-length fields use JAM protocol integer encoding (GP C.5).
 */

import { encodeProtocolInt, decodeProtocolInt } from '../codecs/IntegerCodec';
import { HeaderCodec } from '../codecs/HeaderCodec';
import { BlockCodec } from '../block/BlockCodec';
import { decodeWithBytesUsed, DiscriminatorCodec } from '../codecs';
import { Bytes } from 'scale-ts';
import { Header, Block, TicketsMark } from '../types/types';
import { EpochMarkCodec } from '../codecs/EpochMarkCodec';
import { TicketsMarkCodec } from '../codecs/TicketsMarkCodec';
import { EpochMark } from '../stf/safrole/types';
import { VALIDATOR_COUNT } from '../consts';

// --- Message tags ---
export const TAG_PEER_INFO    = 0x00;
export const TAG_INITIALIZE   = 0x01;
export const TAG_STATE_ROOT   = 0x02;
export const TAG_IMPORT_BLOCK = 0x03;
export const TAG_GET_STATE    = 0x04;
export const TAG_STATE        = 0x05;
export const TAG_ERROR        = 0xFF;

// --- Feature flags ---
export const FEATURE_ANCESTRY = 0x01;
export const FEATURE_FORKS    = 0x02;

// --- Types ---

export interface PeerInfo {
  fuzz_version: number;
  fuzz_features: number;
  jam_version: { major: number; minor: number; patch: number };
  app_version: { major: number; minor: number; patch: number };
  app_name: string;
}

export interface AncestryItem {
  slot: number;
  header_hash: Uint8Array; // 32 bytes
}

export interface InitializeMsg {
  header: Header;
  state: [Uint8Array, Uint8Array][]; // [31-byte key, value][]
  ancestry: AncestryItem[];
}

export type FuzzerMessage =
  | { tag: typeof TAG_PEER_INFO;    peer_info: PeerInfo }
  | { tag: typeof TAG_INITIALIZE;   initialize: InitializeMsg }
  | { tag: typeof TAG_STATE_ROOT;   state_root: Uint8Array }
  | { tag: typeof TAG_IMPORT_BLOCK; block: Block }
  | { tag: typeof TAG_GET_STATE;    header_hash: Uint8Array }
  | { tag: typeof TAG_STATE;        kvs: [Uint8Array, Uint8Array][] }
  | { tag: typeof TAG_ERROR;        message: string };

// --- Decoders ---

function decodePeerInfo(data: Uint8Array, offset: number): PeerInfo {
  const fuzz_version = data[offset++];
  const view = new DataView(data.buffer, data.byteOffset);
  const fuzz_features = view.getUint32(offset, true);
  offset += 4;
  const jam_version = {
    major: data[offset++],
    minor: data[offset++],
    patch: data[offset++],
  };
  const app_version = {
    major: data[offset++],
    minor: data[offset++],
    patch: data[offset++],
  };
  // app_name: protocol-int length prefix + UTF-8 bytes
  const { value: nameLen, bytesRead } = decodeProtocolInt(data.subarray(offset));
  offset += bytesRead;
  const app_name = new TextDecoder().decode(data.subarray(offset, offset + nameLen));
  return { fuzz_version, fuzz_features, jam_version, app_version, app_name };
}

/**
 * Decode a Header from a byte stream, tracking the exact offset consumed.
 * Unlike HeaderCodec.dec, this does NOT assume the input ends at the header boundary.
 * The seal is always 96 bytes in the wire format (GP: E(H) = EU(H) ⌢ Hs).
 *
 * Field order per GP C.23:
 *   HP(32), HR(32), HX(32), E4(HT)(4), ¿HE, ¿HW, E2(HI)(2), HV(96), ↕HO, Hs(96)
 */
function decodeHeaderStreaming(data: Uint8Array, offset: number): { header: Header; bytesUsed: number } {
  const start = offset;

  // parent(32), parent_state_root(32), extrinsic_hash(32)
  const parent = data.slice(offset, offset + 32); offset += 32;
  const parent_state_root = data.slice(offset, offset + 32); offset += 32;
  const extrinsic_hash = data.slice(offset, offset + 32); offset += 32;

  // slot => 4 bytes LE
  const slotView = new DataView(data.buffer, data.byteOffset + offset, 4);
  const slot = slotView.getUint32(0, true);
  offset += 4;

  // epoch_mark => Option (0x00 = None, 0x01 = Some + EpochMark)
  let epoch_mark: EpochMark | null = null;
  const epochByte = data[offset++];
  if (epochByte === 0x01) {
    const remainingSlice = data.subarray(offset);
    epoch_mark = EpochMarkCodec.dec(remainingSlice);
    // EpochMark = 32 (entropy) + 32 (tickets_entropy) + VALIDATOR_COUNT * 64 (validators)
    offset += 64 + VALIDATOR_COUNT * 64;
  } else if (epochByte !== 0x00) {
    throw new Error(`Invalid epoch_mark tag: ${epochByte}`);
  }

  // tickets_mark => Option (0x00 = None, 0x01 = Some + 12*33)
  let tickets_mark: TicketsMark[] | null = null;
  const ticketsByte = data[offset++];
  if (ticketsByte === 0x01) {
    const needed = 12 * 33;
    tickets_mark = TicketsMarkCodec.dec(data.slice(offset, offset + needed));
    offset += needed;
  } else if (ticketsByte !== 0x00) {
    throw new Error(`Invalid tickets_mark tag: ${ticketsByte}`);
  }

  // author_index => E2(HI) — 2 bytes LE
  const authorView = new DataView(data.buffer, data.byteOffset + offset, 2);
  const author_index = authorView.getUint16(0, true);
  offset += 2;

  // entropy_source => HV — 96 bytes
  const entropy_source = data.slice(offset, offset + 96);
  offset += 96;

  // offenders_mark => ↕HO — protocol-int length + 32-byte keys
  const { value: offCount, bytesRead: offCountBytes } = decodeProtocolInt(data.subarray(offset));
  offset += offCountBytes;
  const offenders_mark: Uint8Array[] = [];
  for (let i = 0; i < offCount; i++) {
    offenders_mark.push(data.slice(offset, offset + 32));
    offset += 32;
  }

  // seal => always 96 bytes in wire format
  const seal = data.slice(offset, offset + 96);
  offset += 96;

  const header: Header = {
    parent, parent_state_root, extrinsic_hash, slot,
    epoch_mark, tickets_mark, author_index, entropy_source,
    offenders_mark, seal,
  };

  return { header, bytesUsed: offset - start };
}

function decodeInitialize(data: Uint8Array, offset: number): InitializeMsg {
  // Header — streaming decode that tracks exact bytes consumed
  const { header, bytesUsed: headerBytes } = decodeHeaderStreaming(data, offset);
  offset += headerBytes;

  // State KVs: protocol-int count, then [31-byte key + protocol-int value_len + value] per KV
  const { value: kvCount, bytesRead: kvCountBytes } = decodeProtocolInt(data.subarray(offset));
  offset += kvCountBytes;

  const state: [Uint8Array, Uint8Array][] = [];
  for (let i = 0; i < kvCount; i++) {
    const key = data.slice(offset, offset + 31);
    offset += 31;
    const { value: valLen, bytesRead: valLenBytes } = decodeProtocolInt(data.subarray(offset));
    offset += valLenBytes;
    const value = data.slice(offset, offset + valLen);
    offset += valLen;
    state.push([key, value]);
  }

  // Ancestry: protocol-int count, then [slot(4 LE) + header_hash(32)] per item
  const { value: ancestryCount, bytesRead: ancCountBytes } = decodeProtocolInt(data.subarray(offset));
  offset += ancCountBytes;

  const ancestry: AncestryItem[] = [];
  const dv = new DataView(data.buffer, data.byteOffset);
  for (let i = 0; i < ancestryCount; i++) {
    const slot = dv.getUint32(offset, true);
    offset += 4;
    const header_hash = data.slice(offset, offset + 32);
    offset += 32;
    ancestry.push({ slot, header_hash });
  }

  return { header, state, ancestry };
}

/**
 * Decode a raw message body (without 4-byte length prefix).
 */
export function decodeMessage(data: Uint8Array): FuzzerMessage {
  if (data.length === 0) throw new Error('Empty message');
  const tag = data[0];

  switch (tag) {
    case TAG_PEER_INFO:
      return { tag, peer_info: decodePeerInfo(data, 1) };

    case TAG_INITIALIZE:
      return { tag, initialize: decodeInitialize(data, 1) };

    case TAG_STATE_ROOT:
      if (data.length < 33) throw new Error('StateRoot: need 33 bytes');
      return { tag, state_root: data.slice(1, 33) };

    case TAG_IMPORT_BLOCK: {
      const block = BlockCodec.dec(data.subarray(1));
      return { tag, block };
    }

    case TAG_GET_STATE:
      if (data.length < 33) throw new Error('GetState: need 33 bytes');
      return { tag, header_hash: data.slice(1, 33) };

    case TAG_STATE: {
      let offset = 1;
      const { value: count, bytesRead } = decodeProtocolInt(data.subarray(offset));
      offset += bytesRead;
      const kvs: [Uint8Array, Uint8Array][] = [];
      for (let i = 0; i < count; i++) {
        const key = data.slice(offset, offset + 31);
        offset += 31;
        const { value: valLen, bytesRead: vb } = decodeProtocolInt(data.subarray(offset));
        offset += vb;
        const value = data.slice(offset, offset + valLen);
        offset += valLen;
        kvs.push([key, value]);
      }
      return { tag, kvs };
    }

    case TAG_ERROR: {
      const { value: msgLen, bytesRead } = decodeProtocolInt(data.subarray(1));
      const message = new TextDecoder().decode(data.subarray(1 + bytesRead, 1 + bytesRead + msgLen));
      return { tag, message };
    }

    default:
      throw new Error(`Unknown message tag: 0x${tag.toString(16)}`);
  }
}

// --- Encoders ---

export function encodePeerInfo(info: PeerInfo): Uint8Array {
  const nameBytes = new TextEncoder().encode(info.app_name);
  const nameLen = encodeProtocolInt(nameBytes.length);

  const buf = new Uint8Array(1 + 1 + 4 + 3 + 3 + nameLen.length + nameBytes.length);
  let offset = 0;

  buf[offset++] = TAG_PEER_INFO;
  buf[offset++] = info.fuzz_version;
  new DataView(buf.buffer).setUint32(offset, info.fuzz_features, true);
  offset += 4;
  buf[offset++] = info.jam_version.major;
  buf[offset++] = info.jam_version.minor;
  buf[offset++] = info.jam_version.patch;
  buf[offset++] = info.app_version.major;
  buf[offset++] = info.app_version.minor;
  buf[offset++] = info.app_version.patch;
  buf.set(nameLen, offset);
  offset += nameLen.length;
  buf.set(nameBytes, offset);

  return buf;
}

export function encodeStateRoot(root: Uint8Array): Uint8Array {
  if (root.length !== 32) throw new Error('StateRoot must be 32 bytes');
  const buf = new Uint8Array(33);
  buf[0] = TAG_STATE_ROOT;
  buf.set(root, 1);
  return buf;
}

export function encodeError(message: string): Uint8Array {
  const msgBytes = new TextEncoder().encode(message);
  const msgLen = encodeProtocolInt(msgBytes.length);
  const buf = new Uint8Array(1 + msgLen.length + msgBytes.length);
  buf[0] = TAG_ERROR;
  buf.set(msgLen, 1);
  buf.set(msgBytes, 1 + msgLen.length);
  return buf;
}

export function encodeState(kvs: [Uint8Array, Uint8Array][]): Uint8Array {
  const countEnc = encodeProtocolInt(kvs.length);
  const parts: Uint8Array[] = [Uint8Array.of(TAG_STATE), countEnc];

  for (const [key, value] of kvs) {
    parts.push(key); // 31 bytes
    parts.push(encodeProtocolInt(value.length));
    parts.push(value);
  }

  // Concatenate all parts
  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const buf = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) {
    buf.set(p, offset);
    offset += p.length;
  }
  return buf;
}

// --- Wire framing ---

/**
 * Wrap a message body with a 4-byte LE length prefix for transmission.
 */
export function frameMessage(body: Uint8Array): Uint8Array {
  const framed = new Uint8Array(4 + body.length);
  new DataView(framed.buffer).setUint32(0, body.length, true);
  framed.set(body, 4);
  return framed;
}
