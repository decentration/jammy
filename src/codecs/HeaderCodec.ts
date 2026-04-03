import { Codec } from "scale-ts";
import { decodeWithBytesUsed, DiscriminatorCodec, SetCodec } from ".";
import { Bytes, u32 } from "scale-ts";
import { EpochMarkCodec } from "./EpochMarkCodec";
import { TicketsMarkCodec } from "./TicketsMarkCodec";
import { Header, TicketsMark } from "../types/types";
import { EpochMark } from "../stf/safrole/types";

// GP C.23: EU(H) = E(HP, HR, HX, E4(HT), ¿HE, ¿HW, E2(HI), HV, ↕HO)
// Field order: parent, parent_state_root, extrinsic_hash, slot,
//              epoch_mark, tickets_mark, author_index, entropy_source, offenders_mark, seal

export const HeaderCodec: Codec<Header> = [
  // ENCODER
  (header: Header): Uint8Array => {
    const encParent = Bytes(32).enc(header.parent);
    const encParentRoot = Bytes(32).enc(header.parent_state_root);
    const encExtrinsicHash = Bytes(32).enc(header.extrinsic_hash);

    // slot => 4 bytes LE
    const slotBuf = new Uint8Array(4);
    new DataView(slotBuf.buffer).setUint32(0, header.slot, true);

    // epoch_mark => Option(EpochMarkCodec)
    let encEpoch: Uint8Array;
    if (header.epoch_mark === null) {
      encEpoch = Uint8Array.of(0x00);
    } else {
      const encMarker = EpochMarkCodec.enc(header.epoch_mark);
      encEpoch = new Uint8Array(1 + encMarker.length);
      encEpoch[0] = 0x01;
      encEpoch.set(encMarker, 1);
    }
    // 4) tickets_mark => Option(TicketsMarkCodec)
    let encTickets: Uint8Array;
    if (header.tickets_mark === null) {
      encTickets = new Uint8Array([0x00]);
    } else {
      const raw = TicketsMarkCodec.enc(header.tickets_mark);
      encTickets = new Uint8Array(1 + raw.length);
      encTickets[0] = 0x01;
      encTickets.set(raw, 1);
    }

    // author_index => E2(HI) — 2 bytes LE
    const authorBuf = new Uint8Array(2);
    new DataView(authorBuf.buffer).setUint16(0, header.author_index, true);

    // entropy_source => HV — 96 bytes
    const encEntropy = Bytes(96).enc(header.entropy_source);

    // offenders_mark => ↕HO — DiscriminatorCodec(Bytes(32))
    const encOffenders = DiscriminatorCodec(Bytes(32)).enc(header.offenders_mark);

    // seal => 96 bytes or null
    let encSeal: Uint8Array;
    if (header.seal === null) {
      encSeal = Uint8Array.of(0x00);
    } else {
      if (header.seal.length !== 96) {
        throw new Error("HeaderCodec: Seal must be exactly 96 bytes");
      }
      encSeal = new Uint8Array(header.seal);
    }

    // Concatenate all per GP C.23 order
    const totalSize =
      encParent.length +
      encParentRoot.length +
      encExtrinsicHash.length +
      slotBuf.length +
      encEpoch.length +
      encTickets.length +
      authorBuf.length +
      encEntropy.length +
      encOffenders.length +
      encSeal.length;

    const out = new Uint8Array(totalSize);
    let offset = 0;

    out.set(encParent, offset);          offset += encParent.length;
    out.set(encParentRoot, offset);      offset += encParentRoot.length;
    out.set(encExtrinsicHash, offset);   offset += encExtrinsicHash.length;
    out.set(slotBuf, offset);            offset += slotBuf.length;
    out.set(encEpoch, offset);           offset += encEpoch.length;
    out.set(encTickets, offset);         offset += encTickets.length;
    out.set(authorBuf, offset);          offset += authorBuf.length;
    out.set(encEntropy, offset);         offset += encEntropy.length;
    out.set(encOffenders, offset);       offset += encOffenders.length;
    out.set(encSeal, offset);

    return out;
  },

  // DECODER
  (input: ArrayBuffer | Uint8Array | string) => {
    const uint8 =
      input instanceof Uint8Array
        ? input
        : typeof input === "string"
        ? new TextEncoder().encode(input)
        : new Uint8Array(input);

    let offset = 0;

    // parent(32), parent_state_root(32), extrinsic_hash(32)
    if (offset + 32 > uint8.length) throw new Error("HeaderCodec: not enough data for parent");
    const parent = uint8.slice(offset, offset + 32);
    offset += 32;

    if (offset + 32 > uint8.length) throw new Error("HeaderCodec: not enough data for parent_state_root");
    const parent_state_root = uint8.slice(offset, offset + 32);
    offset += 32;

    if (offset + 32 > uint8.length) throw new Error("HeaderCodec: not enough data for extrinsic_hash");
    const extrinsic_hash = uint8.slice(offset, offset + 32);
    offset += 32;

    // slot => 4 bytes LE
    if (offset + 4 > uint8.length) throw new Error("HeaderCodec: not enough data for slot");
    const slotView = new DataView(uint8.buffer, uint8.byteOffset + offset, 4);
    const slot = slotView.getUint32(0, true);
    offset += 4;

    // epoch_mark => Option(EpochMarkCodec)
    let epoch_mark: EpochMark | null = null;
    if (offset >= uint8.length) {
      throw new Error("HeaderCodec: not enough data for epoch_mark presence byte");
    }
    const epochByte = uint8[offset++];
    if (epochByte === 0x01) {
      if (offset >= uint8.length) {
        throw new Error("HeaderCodec: not enough data for epoch_mark after presence byte");
      }
      const remainingSlice = uint8.slice(offset);
      epoch_mark = EpochMarkCodec.dec(remainingSlice);
      const bytesUsed = 64 + epoch_mark.validators.length * 64;
      offset += bytesUsed;
    } else if (epochByte === 0x00) {
      epoch_mark = null;
    } else {
      throw new Error(`HeaderCodec: invalid epoch_mark option tag: ${epochByte}`);
    }

    // tickets_mark => Option(TicketsMarkCodec)
    const ticketsByte = uint8[offset++];
    let tickets_mark: TicketsMark[] | null = null;
    if (ticketsByte === 0x00) {
      tickets_mark = null;
    } else if (ticketsByte === 0x01) {
      const needed = 12 * 33; // 396
      if (offset + needed > uint8.length) {
        throw new Error(
          `HeaderCodec: not enough data for tickets_mark (need 396, have ${
            uint8.length - offset
          })`
        );
      }
      const slice = uint8.slice(offset, offset + needed);
      offset += needed;
      tickets_mark = TicketsMarkCodec.dec(slice);
    } else {
      throw new Error(`HeaderCodec: invalid tickets_mark tag: ${ticketsByte}`);
    }

    // author_index => E2(HI) — 2 bytes LE (per GP C.23: before entropy_source)
    if (offset + 2 > uint8.length) {
      throw new Error("HeaderCodec: not enough data for author_index");
    }
    const authorView = new DataView(uint8.buffer, uint8.byteOffset + offset, 2);
    const author_index = authorView.getUint16(0, true);
    offset += 2;

    // entropy_source => HV — 96 bytes
    if (offset + 96 > uint8.length) throw new Error("HeaderCodec: not enough data for entropy_source (96 bytes)");
    const entropy_source = uint8.slice(offset, offset + 96);
    offset += 96;

    // offenders_mark => ↕HO — DiscriminatorCodec(Bytes(32)) (per GP C.23: after entropy_source)
    {
      const slice = uint8.slice(offset);
      const { value: offendersVal, bytesUsed } = decodeWithBytesUsed(
        DiscriminatorCodec(Bytes(32)), slice
      );
      offset += bytesUsed;
      var offenders_mark = offendersVal;
    }

    // seal => 96 bytes or null
    let seal: Uint8Array | null = null;
    if (offset < uint8.length) {
      const potentialSealByte = uint8[offset];
      if (potentialSealByte === 0x00) {
        seal = null;
        offset++;
      } else {
        if (offset + 96 > uint8.length) {
          throw new Error("HeaderCodec: not enough data for seal (96 bytes expected)");
        }
        seal = uint8.slice(offset, offset + 96);
        offset += 96;
      }
    } else {
      seal = null;
    }

    return {
      parent,
      parent_state_root,
      extrinsic_hash,
      slot,
      epoch_mark,
      tickets_mark,
      offenders_mark,
      author_index,
      entropy_source,
      seal,
    };
  },
] as unknown as Codec<Header>;

HeaderCodec.enc = HeaderCodec[0];
HeaderCodec.dec = HeaderCodec[1];
