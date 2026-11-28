import { ExitReasonType } from "../../../types";
import { WHO, OK } from "../../consts";
import { C, BYTES_PER_BLESS_HASH } from "../../consts";
import { finish } from "../../helpers";
import { HostCallHandler } from "../../types";
import { readBytes } from "../../../instructions/helpers";
import { checkAccess } from "../../../memory";

// ΩB – bless (selector 14) — GP B.19-B.20
// Sets the privileged service indices and always-accumulate list.
// let [m, a, v, r, o, n] = φ7...+6
// m = manager, a = assign memory offset, v = designate, r = register,
// o = always-acc memory offset, n = always-acc count
export const blessHandler: HostCallHandler = (state, _id, env) => {
  const mRaw = BigInt.asUintN(64, state.registers[7]);         // (m) manager service ID
  const aOff = Number(BigInt.asUintN(32, state.registers[8])); // memory offset for assign array
  const vRaw = BigInt.asUintN(64, state.registers[9]);         // (v) designate service ID
  const rRaw = BigInt.asUintN(64, state.registers[10]);        // (r) register service ID
  const o = Number(BigInt.asUintN(32, state.registers[11]));   // memory offset for always-acc entries
  const n = Number(BigInt.asUintN(32, state.registers[12]));   // count of always-acc entries

  // check if we have enough bytes to read.
  // 12 bytes per bless hash, so 8 bytes for the hash and 4 bytes for the selector.
  const need = BYTES_PER_BLESS_HASH * n;

  // GP: (☇, …) if {z, a} ∋ ∇ — both memory reads must be ⊆ Vµ, else hard fault (no lazy-map).
  if (checkAccess(state.context!.pageTable, aOff, 4 * C, false) !== undefined
      || (n > 0 && checkAccess(state.context!.pageTable, o, need, false) !== undefined)) {
    return { state: { ...state, exit: { type: ExitReasonType.Panic, detail: "bless-payload-oob" } }, ok: true };
  }

  // GP B.20: Read assign array — C service IDs (4 bytes each) from memory at offset a
  // let a = E4⁻¹(µ[a..a+4C])  if N[a..a+4C] ⊆ Vµ
  const assignBytes = readBytes(state, aOff, 4 * C);
  if (!assignBytes.bytes) {
    // Page fault reading assign array → propagate
    return { state: assignBytes.state, ok: true };
  }
  const assign: number[] = [];
  for (let i = 0; i < C; i++) {
    const dv = new DataView(assignBytes.bytes.buffer, assignBytes.bytes.byteOffset + i * 4, 4);
    assign.push(dv.getUint32(0, true)); // u32 LE
  }

  // GP B.20: Read always-accumulate entries — n entries of 12 bytes each from memory at offset o
  // let z = { (s ↦ g) where E4(s)⌢E8(g) = µ[o+12i..+12] | i ∈ Nn }
  const alwaysAcc: { id: number; gas: bigint }[] = [];
  if (n > 0) {
    const zBytes = readBytes(state, o, need);
    if (!zBytes.bytes) {
      // Page fault reading always-acc entries → propagate
      return { state: zBytes.state, ok: true };
    }
    for (let i = 0; i < n; i++) {
      const base = i * BYTES_PER_BLESS_HASH;
      const dv = new DataView(zBytes.bytes.buffer, zBytes.bytes.byteOffset + base, 12);
      const svcId = dv.getUint32(0, true);   // E4(s) = u32 LE
      const gas = BigInt(dv.getUint32(4, true)) | (BigInt(dv.getUint32(8, true)) << 32n); // E8(g) = u64 LE
      alwaysAcc.push({ id: svcId, gas });
    }
  }

  // GP: (▸, WHO, …) otherwise if (m, v, r) ∉ N³S — the raw u64 registers must each be
  // < 2^32. (Previously truncated to u32 before the test, so WHO could never fire.)
  if (mRaw >> 32n !== 0n || vRaw >> 32n !== 0n || rRaw >> 32n !== 0n) {
    return finish(state, WHO);
  }
  const m = Number(mRaw);
  const v = Number(vRaw);
  const r = Number(rRaw);

  // Stage bless result — the accumulate pipeline will apply to χ
  const xe = env.acc?.allocator?.env;
  if (xe) {
    (xe as any).blessResult = {
      manager: m,
      assign,
      designate: v,
      register: r,
      alwaysAcc,
    };
    // GP ΩB: OK sets (x′e)(m,a,v,r,z) in the context itself, so later host calls of this
    // invocation gate on the blessed indices (ΩD xs ≠ (xe)v, ΩA xs ≠ (xe)a[c], ΩN (xe)m/(xe)r);
    // z is carried in blessResult. The new a replaces any earlier ΩA hand-off of this invocation.
    xe.managerId = mRaw;
    xe.designatorId = vRaw;
    xe.root = rRaw;
    xe.assignersByCore = assign.map(BigInt);
    xe.assignServiceAccount?.clear();
  }

  return finish(state, OK);
};
