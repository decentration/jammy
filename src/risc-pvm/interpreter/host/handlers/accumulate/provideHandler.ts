import { hash } from "../../../../../utils/crypto";
import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { NONE, WHO, HUH, OK } from "../../consts";
import { finish } from "../../helpers";
import { AccumulateX, HostCallHandler, ServiceAccount } from "../../types";
import { getStagedOnly } from "./helpers";

// ΩP – provide (selector 26)
export const provideHandler: HostCallHandler = (s, _id, env) => {
  const sel  = BigInt.asUintN(64, s.registers[7]); // service selector: NONE -> xs else explicit id
  const off  = Number(s.registers[8]);             // (o)
  const len  = Number(s.registers[9]);             // z

  // GP ΩP: i = µ[o..o+z] if ⊆ Vµ else ∇ → ☇ (hard fault, not lazy-map)
  if (len > 0 && checkAccess(s.context!.pageTable, off, len, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "provide-blob-oob" } }, ok: true };
  }
  const { bytes: i, state: s1 } = readBytes(s, off, len);
  if (!i) return { state: s1, ok: true }; // propagate page fault from readBytes

  const xsId = env.acc?.allocator?.env?.currentServiceId;
  const sId  = (sel === NONE) ? xsId : sel;
  if (sId === undefined) return finish(s1, WHO);

  // GP: a = (xe)d[s] — the full accumulation service dictionary (staged view falling
  // back to committed), NOT only accounts already staged this invocation.
  const a = getStagedOnly(env, sId) as ServiceAccount | undefined;
  if (!a) return finish(s1, WHO);

  // check ledger: al[(H(i), z)] must be [] (empty solicitation)
  const h = hash(i);
  const hHex = Buffer.from(h).toString("hex");

  const inner = a.ledger?.get(hHex);
  let entry = inner?.get(len);

  // Fuzzer raw-C3 path: the in-memory ledger is never seeded from raw pre_state trie
  // entries; recover the committed a_l tuple for the OWN service via the same
  // forward-computed-key fallback solicit/forget/query use.
  if (entry === undefined && sId === xsId && env.queryAvailability) {
    const ts = env.queryAvailability(h, len);
    if (ts !== undefined) entry = new Uint8Array(ts.length * 8); // only the CARDINALITY matters below
  }

  if (!entry || entry.length !== 0) return finish(s1, HUH);

  // (s, i) within in xp must be unique
  const ax = env.acc.allocator as AccumulateX;
  ax.provides ??= [] as Array<{ s: bigint; i: Uint8Array }>;
  ax.providesSeen ??= new Map<bigint, Set<string>>();

  const iHex = Buffer.from(i).toString("hex");
  let seenForS = ax.providesSeen.get(sId);
  if (!seenForS) {
    seenForS = new Set<string>();
    ax.providesSeen.set(sId, seenForS);
  }
  if (seenForS.has(iHex)) return finish(s1, HUH);

  seenForS.add(iHex);
  ax.provides.push({ s: sId, i: i.slice() });

  return finish(s1, OK);
};
