
import { StatsState, StatsInput, StatsOutput, PerformanceRecord, FlatStatsState } from "./types";
import { EPOCH_LENGTH } from "../../consts";
import { toHexNoPrefix } from "../../utils";

function keyHex(k: Uint8Array | string): string {
  return typeof k === "string" ? k.toLowerCase().replace(/^0x/, "") : toHexNoPrefix(k);
}

/**
 * applyStatsStf:
 * The state-transition logic for the statistics module.
 */
export function applyStatsStf(
  preState: StatsState,
  input: StatsInput
): { output: StatsOutput; postState: StatsState } {
    const e = Math.floor(preState.slot / EPOCH_LENGTH);
    const ePrime = Math.floor(input.slot / EPOCH_LENGTH);
  
    // old references
    const oldAccumulator = preState.vals_curr_stats;
    const oldPrevious = preState.vals_last_stats;
  
    let newAccumulator: PerformanceRecord[];
    let newPrevious: PerformanceRecord[];
  
    // Check if we rotate epoch stats
    if (ePrime === e) {
      // Same epoch => keep the existing (current, last)
      newAccumulator = clonePerformanceArray(oldAccumulator);
      newPrevious    = clonePerformanceArray(oldPrevious);
    } else {
      // New epoch => shift current -> last, and zero out new current
      newAccumulator = zeroPerformanceArray(oldAccumulator.length);
      newPrevious    = clonePerformanceArray(oldAccumulator);
    }
  
    // Equation (13.4): update newAccumulator with the extrinsic data
  
    // 1) If v == author_index => increment blocks, tickets, preimages, preimages_size...
    if (newAccumulator[input.author_index]) {
      // blocks
      newAccumulator[input.author_index].blocks += 1;
  
      // tickets
      newAccumulator[input.author_index].tickets += input.extrinsic.tickets.length;
  
      // pre_images and pre_images_size
      newAccumulator[input.author_index].pre_images += input.extrinsic.preimages.length;
      let totalPreimagesSize = 0;
      for (const pre of input.extrinsic.preimages) {
        totalPreimagesSize += pre.blob.length;
      }
      newAccumulator[input.author_index].pre_images_size += totalPreimagesSize;
    }
  
    // 2) GP 13.5: π′_V[v]_g ≡ a[v]_g + (κ′_v ∈ G) — boolean, against the reporters
    // set G (GP 11.26). G holds Ed25519 KEYS resolved from the assignment set M/M*,
    // which may be the previous epoch's validators — so credential indices cannot be
    // credited directly; map each κ′ entry's key into G instead.
    if (input.reporters !== undefined) {
      const gSet = new Set(input.reporters.map(keyHex));
      for (let v = 0; v < newAccumulator.length; v++) {
        const val = preState.curr_validators?.[v];
        if (val && gSet.has(keyHex(val.ed25519))) {
          newAccumulator[v].guarantees += 1;
        }
      }
    } else {
      // No reporters supplied (stats-only vectors): credential indices ARE κ′ indices
      // there; still boolean per GP (a validator guaranteeing on two cores gets +1).
      const credited = new Set<number>();
      for (const g of input.extrinsic.guarantees) {
        for (const sig of g.signatures) credited.add(sig.validator_index);
      }
      for (const v of credited) {
        if (newAccumulator[v]) newAccumulator[v].guarantees += 1;
      }
    }
  
    // 3) For each assurance => increment assurances for that validator_index
    if (process.env.JAM_DEBUG_ACC === "1") console.log(`[stats] assurances: count=${input.extrinsic.assurances.length} indices=[${input.extrinsic.assurances.map((a: any) => a.validator_index).join(',')}] accumLen=${newAccumulator.length}`);
    for (const a of input.extrinsic.assurances) {
      if (newAccumulator[a.validator_index]) {
        newAccumulator[a.validator_index].assurances += 1;
      }
    }
    
    // TODO: confirm that post state for tau and kappa prime is the same as the pre_state because
    // they are not modified in this function
    const postState: StatsState = {
        vals_curr_stats: newAccumulator,
        vals_last_stats: newPrevious,
        // cores: preState.cores,
        // services: preState.statistics.services,
    
      slot: preState.slot,
      curr_validators: preState.curr_validators,
    };
  
    // Always null output
    const output: StatsOutput = null;
  
    return { output, postState };
  }
  
  
  function clonePerformanceArray(
    arr: PerformanceRecord[]
  ): PerformanceRecord[] {
    return arr.map((rec) => ({ ...rec }));
  }
  
  function zeroPerformanceArray(
    length: number
  ): PerformanceRecord[] {
    const out: PerformanceRecord[] = [];
    for (let i = 0; i < length; i++) {
      out.push({
        blocks: 0,
        tickets: 0,
        pre_images: 0,
        pre_images_size: 0,
        guarantees: 0,
        assurances: 0,
      });
    }
    return out;
  }