import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";
import { ExitReasonType } from "../../../types";
import { SVC_ID, OK, PAYLOAD_BYTES, HUH } from "../../consts";
import { decodeDesignationsVector, finish } from "../../helpers";
import { HostCallHandler, ServiceAccount } from "../../types";


// ΩD – designate (selector 16)
// GP gate order: (☇ if v = ∇) → (HUH if xs ≠ (xe)v) → (OK, sets ι′ = v)
export const designateHandler: HostCallHandler = (s, _id, env) => {
  const srcPtr = Number(s.registers[7]); // (o)

  // GP ΩD: v = [µ[o+336i..+336] | i < V] if ⊆ Vµ else ∇ → ☇ (hard fault, not lazy-map)
  if (checkAccess(s.context!.pageTable, srcPtr, PAYLOAD_BYTES, false) !== undefined) {
    return { state: { ...s, exit: { type: ExitReasonType.Panic, detail: "designate-payload-oob" } }, ok: true };
  }
  const { bytes, state: s1 } = readBytes(s, srcPtr, PAYLOAD_BYTES);
  if (!bytes) return { state: s1, ok: true }; // propagate page fault from readBytes

  const xe = env.acc?.allocator?.env!;

  // GP: (▸, HUH, (xe)i) otherwise if xs ≠ (xe)v — only the designator privilege χV
  // gets OK; every other caller folds HUH (result-code seed fold).
  if (xe.designatorId === undefined || xe.currentServiceId !== xe.designatorId) {
    return finish(s1, HUH);
  }

  const parsed = decodeDesignationsVector(bytes);
  if (!parsed) return finish(s1, HUH);

  xe.designationsRaw = bytes.slice();
  xe.designations = parsed.designations;
  xe.designationEntries = parsed.entries;


  return finish(s1, OK);
};