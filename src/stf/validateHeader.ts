/**
 * Header validity checks not performed by the individual STFs:
 *   GP 5.2 parent hash, 5.4-5.6 extrinsic hash, 5.7 slot, 5.8 prior state root,
 *   5.9 author index, 6.15 ticket id = Y(HS), 6.16 fallback seal key = HA,
 *   6.15-6.17 seal HS and entropy source HV signatures,
 *   6.27 epoch marker HE, 6.28 tickets marker HW, 10.20 offenders marker HO.
 * Each returns an error string for an invalid block, or null.
 */

import { Block, Header, ExtrinsicData, TicketCodec, AssuranceCodec, SignatureCodec, TicketsMark } from '../types/types';
import { DiscriminatorCodec, DisputeCodec, PreimageCodec, ReportCodec } from '../codecs';
import { HeaderCodec } from '../codecs/HeaderCodec';
import { encodeProtocolInt } from '../codecs/IntegerCodec';
import { concatAll } from '../codecs/utils';
import { hash } from '../utils/crypto';
import { toHex } from '../utils';
import { ietfVrfOutput } from '../ffi/ring-vrf-ffi/ring_vrf_ffi';
import { ietfVrfVerify } from '../utils/ietfVrf';
import { CONTEST_DURATION, EPOCH_LENGTH } from '../consts';
import { BlockState } from './applyBlockStf';
import { outsideIn } from './safrole/helpers';
import { SafroleOutput } from './safrole/types';

const eq = (a: Uint8Array, b: Uint8Array): boolean => toHex(a) === toHex(b);
const eqKeys = (a: Uint8Array[], b: Uint8Array[]): boolean => a.length === b.length && a.every((k, i) => eq(k, b[i]));
const eqTickets = (a: TicketsMark[], b: TicketsMark[]): boolean =>
  a.length === b.length && a.every((t, i) => eq(t.id, b[i].id) && t.attempt === b[i].attempt);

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
  prior: BlockState,
  priorStateRoot: Uint8Array,
): string | null {
  const h = block.header;
  // GP 5.2: HP ≡ H(E(P(H)))
  if (parentHash && !eq(h.parent, parentHash)) return 'parent hash mismatch';
  // GP 5.7: P(H)T < HT
  if (h.slot <= prior.tau) return 'slot not greater than parent slot';
  // GP 5.8: HR ≡ Mσ(σ)
  if (!eq(h.parent_state_root, priorStateRoot)) return 'parent state root mismatch';
  // GP 5.4
  if (!eq(h.extrinsic_hash, extrinsicHash(block.extrinsic))) return 'extrinsic hash mismatch';
  // GP 6.28: HW ≡ Z(γA) if e′ = e ∧ m < Y ≤ m′ ∧ |γA| = E, otherwise ∅
  const [e, m] = [Math.floor(prior.tau / EPOCH_LENGTH), prior.tau % EPOCH_LENGTH];
  const [e2, m2] = [Math.floor(h.slot / EPOCH_LENGTH), h.slot % EPOCH_LENGTH];
  const winning = e2 === e && m < CONTEST_DURATION && CONTEST_DURATION <= m2 && prior.gamma_a.length === EPOCH_LENGTH;
  if (winning !== (h.tickets_mark !== null)) return 'unexpected tickets marker';
  if (winning && !eqTickets(h.tickets_mark!, outsideIn(prior.gamma_a))) return 'tickets marker mismatch';
  // GP 10.20: HO ≡ [f | (r, f, s) <- EC] ⌢ [f | (r, v, f, s) <- EF]
  const { culprits, faults } = block.extrinsic.disputes;
  if (!eqKeys(h.offenders_mark, [...culprits.map((c) => c.key), ...faults.map((f) => f.key)])) {
    return 'offenders marker mismatch';
  }
  return null;
}

// Seal key of slot HT against the posterior γ′S and κ′, and the HS / HV signatures.
export function validateHeaderAuthor(h: Header, post: BlockState): string | null {
  // GP 5.9: HI ∈ NV, HA ≡ κ′[HI]b
  if (h.author_index >= post.kappa.length) return 'author index out of range';
  const ha = post.kappa[h.author_index].bandersnatch;
  const gs = post.gamma_s;
  const seal = h.seal ?? new Uint8Array(0);
  // GP C.23: EU(H) is E(H) without the trailing 96-octet seal
  const full = HeaderCodec.enc(h);
  const unsigned = full.slice(0, full.length - 96);
  const eta3 = post.eta[3];
  const enc = (x: string) => new TextEncoder().encode(x);
  if ('keys' in gs) {
    // GP 6.16: fallback keys ⟹ γ′S[HT mod E] must equal HA = κ′[HI]b
    if (!eq(gs.keys[h.slot % gs.keys.length], ha)) return 'unexpected author';
    // GP 6.16: HS ∈ V̄^{EU(H)}_{HA}⟨XF ⌢ η′3⟩
    if (!ietfVrfVerify(ha, concatAll(enc('jam_fallback_seal'), eta3), unsigned, seal)) return 'invalid seal';
  } else {
    // GP 6.15: γ′S ∈ ⟦T⟧ ⟹ iy = Y(HS), i = γ′S[HT]↺
    let y: Uint8Array;
    try {
      y = ietfVrfOutput(h.seal ?? new Uint8Array(0));
    } catch {
      return 'invalid seal';
    }
    const ticket = gs.tickets[h.slot % gs.tickets.length];
    if (!eq(ticket.id, y)) return 'seal does not match ticket';
    // GP 6.15: HS ∈ V̄^{EU(H)}_{HA}⟨XT ⌢ η′3 ⌢ ie⟩
    if (!ietfVrfVerify(ha, concatAll(enc('jam_ticket_seal'), eta3, Uint8Array.of(ticket.attempt)), unsigned, seal)) return 'invalid seal';
  }
  // GP 6.17: HV ∈ V̄^{[]}_{HA}⟨XE ⌢ Y(HS)⟩
  let ys: Uint8Array;
  try {
    ys = ietfVrfOutput(seal);
  } catch {
    return 'invalid seal';
  }
  if (!ietfVrfVerify(ha, concatAll(enc('jam_entropy'), ys), new Uint8Array(0), h.entropy_source)) return 'invalid entropy source';
  return null;
}

// Epoch marker against the one built by the Safrole STF from η0, η1 and γ′P.
export function validateHeaderEpochMark(h: Header, safrole: SafroleOutput): string | null {
  if ('err' in safrole) return null; // the Safrole error itself rejects the block
  // GP 6.27: HE ≡ (η0, η1, [(kb, ke) | k <- γ′P]) if e′ > e, otherwise ∅
  const em = safrole.ok.epoch_mark;
  if ((em === null) !== (h.epoch_mark === null)) return 'unexpected epoch marker';
  if (em && h.epoch_mark) {
    const hm = h.epoch_mark;
    if (!eq(hm.entropy, em.entropy) || !eq(hm.tickets_entropy, em.tickets_entropy)) return 'epoch marker entropy mismatch';
    if (!eqKeys(hm.validators.map((v) => v.bandersnatch), em.validators.map((v) => v.bandersnatch))
      || !eqKeys(hm.validators.map((v) => v.ed25519), em.validators.map((v) => v.ed25519))) {
      return 'epoch marker validators mismatch';
    }
  }
  return null;
}
