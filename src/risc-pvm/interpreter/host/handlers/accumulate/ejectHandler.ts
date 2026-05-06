import { readBytes } from "../../../instructions/helpers";
import { ExitReasonType } from "../../../types";
import { HASH_BYTES, SVC_ID, WHO, HUH, OK, D } from "../../consts";
import { finish, readU64LE } from "../../helpers";
import { HostCallHandler, ServiceAccount } from "../../types";
import { getMergedXs, getStagedOnly, stageAccount, stageTombstone } from "./helpers";

// ΩJ – eject (selector 21)
// 0.7.2
//
// INPUTS:
//   [d, o] = φ7,8
//   r7 = (d) candidate service ID to eject
//   r8 = (o) pointer to 32-byte hash (h)
//
// DERIVED:
//   h = µ[o..o+32) memory read from o and o+32; panic if unmapped
//   d = (xe)d[d]          — candidate service account
//   l = max(81, d_o) - 81 — preimage lookup length
//   s' = xs except s'_b = (xs)_b + d_b
//
// GATES:
//   h = ∇                          -> PANIC (memory fault)
//   d = ∇ ∨ d_c ≠ E₃₂(xs)        -> WHO
//   d_i ≠ 2 ∨ (h,l) ∉ d_l        -> HUH
//   d_l[h,l] = [x,y], y < t − D   -> OK
//   otherwise                      -> HUH
//
// EFFECT (on OK):
//   (xe)d ∖ {d} ∪ {xs ↦ s'}  — remove d, update xs balance
const EJECT_DELAY = BigInt(D);
export const ejectHandler: HostCallHandler = (s, _id, env) => {
  const ejectId = BigInt.asUintN(64, s.registers[7]); // d — candidate service ID
  const off = Number(s.registers[8]);                 // o — pointer to 32-byte hash h

  // DERIVED: h = µ[o..o+32]
  const { bytes: h, state: s1 } = readBytes(s, off, HASH_BYTES);
  if (!h) return { state: { ...s, exit: { type: ExitReasonType.Panic } }, ok: true };

  const xe = env.acc?.allocator?.env!;
  const currentServiceId = xe.currentServiceId ?? SVC_ID;
  const xs = getMergedXs(env); // merged (staged over committed)
  if (!xs) return finish(s1, WHO);

  // GATE: d = ∇ (cannot eject self)
  if (ejectId === currentServiceId) return finish(s1, WHO);

  // DERIVED: d = (xe)d[d] — candidate must exist
  const dService = getStagedOnly(env, ejectId);
  if (!dService) return finish(s1, WHO);

  // GATE: candidate's code hash must equal current service ID
  // encoded as 4-byte little-endian, zero-padded to 32 bytes (GP B.7)
  const expectedCodeHash = new Uint8Array(32);
  const sid = Number(currentServiceId & 0xFFFFFFFFn);
  expectedCodeHash[0] = sid & 0xFF;
  expectedCodeHash[1] = (sid >> 8) & 0xFF;
  expectedCodeHash[2] = (sid >> 16) & 0xFF;
  expectedCodeHash[3] = (sid >> 24) & 0xFF;

  // Convert to bigint using same BE convention as rootCodeHash
  const expectedAsBigInt = BigInt('0x' + Buffer.from(expectedCodeHash).toString('hex'));

  if (dService.rootCodeHash !== expectedAsBigInt) {
    return finish(s1, WHO);
  }

  // GATE: di != 2 -> HUH — storage items count must equal 2 (eq 9.8)
  const di = dService.storageItems ?? 0;
  if (di !== 2) return finish(s1, HUH);

  // DERIVED: l = max(81, do) - 81
  const dOff = Number(dService.storedOctets ?? 81n);
  const l = Math.max(81, dOff) - 81;

  // GATE: (h,l) ∉ dl -> HUH — preimage must exist in lookup
  const hHex = Buffer.from(h).toString("hex");
  const tuple = dService.ledger?.get(hHex)?.get(l);
  if (!tuple || tuple.length < 16) return finish(s1, HUH);

  // GATE: dl[h,l] = [x,y], y < t − D -> OK, otherwise -> HUH
  // GP uses unsigned modular arithmetic: when t < D, (t - D) wraps to a large positive value
  const y = readU64LE(tuple, 8);
  const t = env.now?.() ?? 0n;
  if (!(y < BigInt.asUintN(32, t - EJECT_DELAY))) return finish(s1, HUH);

  // EFFECT: s' = xs except s'_b = (xs)_b + d_b
  const newXs: ServiceAccount = { ...xs, balance: xs.balance + dService.balance };

  stageAccount(env, currentServiceId, newXs);
  stageTombstone(env, ejectId);

  return finish(s1, OK);
};
