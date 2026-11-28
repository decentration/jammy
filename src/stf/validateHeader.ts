/**
 * Header validity checks not performed by the individual STFs:
 *   GP 5.2 parent hash, 5.4-5.6 extrinsic hash, 5.7 slot, 5.8 prior state root,
 *   5.9 author index, 6.15 ticket id = Y(HS), 6.16 fallback seal key = HA.
 * Not checked: epoch marker HE (6.27), tickets marker HW (6.28), offenders marker HO,
 *   and the HS / HV signatures (6.15-6.17).
 * Each returns an error string for an invalid block, or null.
 */

import { Block, Header, ExtrinsicData, TicketCodec, AssuranceCodec, SignatureCodec } from '../types/types';
import { DiscriminatorCodec, DisputeCodec, PreimageCodec, ReportCodec } from '../codecs';
import { encodeProtocolInt } from '../codecs/IntegerCodec';
import { concatAll } from '../codecs/utils';
import { hash } from '../utils/crypto';
import { toHex } from '../utils';
import { ietfVrfOutput } from '../ffi/ring-vrf-ffi/ring_vrf_ffi';
import { BlockState } from './applyBlockStf';

const eq = (a: Uint8Array, b: Uint8Array): boolean => toHex(a) === toHex(b);

// GP 5.4-5.6: HX ≡ H(E(H#([ET(ET), EP(EP), g, EA(EA), ED(ED)])))
//   g = E(↕[(H(r), E4(t), ↕a) | (r, t, a) <- EG])
export function extrinsicHash(x: ExtrinsicData): Uint8Array {
  const g = concatAll(
    encodeProtocolInt(x.guarantees.length),
    ...x.guarantees.map((gu) => {
      const t = new Uint8Array(4);
      new DataView(t.buffer).setUint32(0, gu.slot, true);
      return concatAll(hash(ReportCodec.enc(gu.report)), t, DiscriminatorCodec(SignatureCodec).enc(gu.signatures));
    }),
  );
  return hash(concatAll(
    hash(DiscriminatorCodec(TicketCodec).enc(x.tickets)),
    hash(DiscriminatorCodec(PreimageCodec).enc(x.preimages)),
    hash(g),
    hash(DiscriminatorCodec(AssuranceCodec).enc(x.assurances)),
    hash(DisputeCodec.enc(x.disputes)),
  ));
}

// Checks against the parent block and prior state, before any transition.
export function validateHeaderPrior(
  block: Block,
  parentHash: Uint8Array | null,
  priorTau: number,
  priorStateRoot: Uint8Array,
): string | null {
  const h = block.header;
  // GP 5.2: HP ≡ H(E(P(H)))
  if (parentHash && !eq(h.parent, parentHash)) return 'parent hash mismatch';
  // GP 5.7: P(H)T < HT
  if (h.slot <= priorTau) return 'slot not greater than parent slot';
  // GP 5.8: HR ≡ Mσ(σ)
  if (!eq(h.parent_state_root, priorStateRoot)) return 'parent state root mismatch';
  // GP 5.4
  if (!eq(h.extrinsic_hash, extrinsicHash(block.extrinsic))) return 'extrinsic hash mismatch';
  return null;
}

// Seal key of slot HT against the posterior γ′S and κ′.
// Signature validity of HS (GP 6.15-6.16) and HV (GP 6.17) is not verified here.
export function validateHeaderAuthor(h: Header, post: BlockState): string | null {
  // GP 5.9: HI ∈ NV, HA ≡ κ′[HI]b
  if (h.author_index >= post.kappa.length) return 'author index out of range';
  const ha = post.kappa[h.author_index].bandersnatch;
  const gs = post.gamma_s;
  if ('keys' in gs) {
    // GP 6.16: fallback keys ⟹ γ′S[HT mod E] must equal HA = κ′[HI]b
    if (!eq(gs.keys[h.slot % gs.keys.length], ha)) return 'unexpected author';
  } else {
    // GP 6.15: γ′S ∈ ⟦T⟧ ⟹ iy = Y(HS), i = γ′S[HT]↺
    let y: Uint8Array;
    try {
      y = ietfVrfOutput(h.seal ?? new Uint8Array(0));
    } catch {
      return 'invalid seal';
    }
    if (!eq(gs.tickets[h.slot % gs.tickets.length].id, y)) return 'seal does not match ticket';
  }
  return null;
}
