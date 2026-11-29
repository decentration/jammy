import { arrayEqual, toHex } from "../utils";
import { AncestorItem } from "./types";

/**
 * Ancestor set A (GP 5.3) as the retained series of the last L headers,
 * held as (slot, header hash) pairs ordered by slot, oldest first.
 *
 * GP 5.3: h ∈ A ⇔ h = H ∨ (∃i ∈ A : h = P(i)); only headers of the
 * previous L timeslots need to be kept (GP 11.34, 11.35).
 */

// Keep only the most recent `max` items, ordered by slot (oldest first)
function keepLast(items: AncestorItem[], max: number): AncestorItem[] {
  const sorted = [...items].sort((a, b) => a.slot - b.slot);
  return max > 0 && sorted.length > max ? sorted.slice(sorted.length - max) : sorted;
}

/**
 * Ancestry at the start of a session: the supplied list plus the initial
 * header itself, which is the parent of the first imported block. A header
 * listed more than once is kept once, so it fills only one of the L places.
 */
export function initAncestry(supplied: AncestorItem[], head: AncestorItem, max: number): AncestorItem[] {
  const items: AncestorItem[] = [];
  const seen = new Set<string>();
  for (const a of [...supplied, head]) {
    const key = `${a.slot}:${toHex(a.header_hash)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ slot: a.slot, header_hash: a.header_hash.slice() });
  }
  return keepLast(items, max);
}

/** Ancestry of a newly imported block: the ancestry of its parent followed by the block itself. */
export function extendAncestry(parentAncestry: AncestorItem[], block: AncestorItem, max: number): AncestorItem[] {
  return keepLast([...parentAncestry, { slot: block.slot, header_hash: block.header_hash.slice() }], max);
}

/** GP 11.35: ∃h ∈ A : h_T = x_t ∧ H(h) = x_l */
export function inAncestry(ancestry: AncestorItem[], slot: number, headerHash: Uint8Array): boolean {
  return ancestry.some(a => a.slot === slot && arrayEqual(a.header_hash, headerHash));
}
