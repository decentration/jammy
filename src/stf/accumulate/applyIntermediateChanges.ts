import { compareBytes, toHex } from "../../utils";
import { AccumulateEphemeral, AccumulateState } from "./types";

export function applyIntermediateChanges(
  state: AccumulateState,
  ephemerals: AccumulateEphemeral[],
  slot: number
): void {
  const touched = new Set<number>();

  for (const ep of ephemerals) {
    const sid: number = ep.serviceId;
    const acc = state.accounts.find(a => a.id === sid);
    if (!acc) continue;

    // 1) apply storage deletes first
    for (const k of ep.storageDeletes ?? []) {
      const hexKey = toHex(k);
      acc.data.storage = acc.data.storage.filter(
        e => toHex(e.key) !== hexKey
      );
    }
    // 2) apply storage writes (upsert)
    for (const w of ep.storageWrites ?? []) {
      const hexKey = toHex(w.key);
      const idx = acc.data.storage.findIndex(
        e => toHex(e.key) === hexKey
      );
      if (idx >= 0) {
        acc.data.storage[idx].value = w.value;
      } else {
        acc.data.storage.push({ key: w.key, value: w.value });
      }
    }

    if ((ep.storageWrites?.length ?? 0) + (ep.storageDeletes?.length ?? 0) > 0) {
      touched.add(sid);
    }
  }

  // 3) Recompute counters from storage for touched services
  for (const sid of touched) {
    const acc = state.accounts.find(a => a.id === sid)!;
    acc.data.storage.sort((a, b) => compareBytes(a.key, b.key));
    acc.data.service.items = acc.data.storage.length;
    acc.data.service.bytes = BigInt(
      acc.data.storage.reduce((sum, e) => sum + e.value.length, 0)
    );
    acc.data.service.last_accumulation_slot = slot;
  }
}
