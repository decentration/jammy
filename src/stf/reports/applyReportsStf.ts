
import { arrayEqual, convertToReadableFormat, toHex } from "../../utils";
import { CORES_COUNT, MAX_BLOCKS_HISTORY, VALIDATOR_COUNT, MAX_WORK_SIZE, ROTATION_PERIOD, TOTAL_ACCUMULATE_GAS, TIMEOUT, EPOCH_LENGTH, VALIDATORS_PER_CORE, LOOKUP_ANCHOR_MAX_AGE } from "../../consts";
import { alreadyInRecentBlocks, areSortedAndUniqueByValidatorIndex, finalizeReporters, findExportsRoot, inRecentBlocksOrNew, normalizeGasFields } from "./helpers";
import { Ed25519Public, SegmentItem } from "../../types/types";
import { verifyReportSignature } from "./verifyReportSignature";
import { hexStringToBytes, toBytes } from "../../codecs";
import { ReportsState, ReportsInput, ReportsOutput, ReporterItem, ErrorCode } from "./types"; 
import { superPeaks } from "../../mmr/superPeaks";
import { getPermutationSeed } from "../../shuffle";
import { isPrevRotationInSameEpoch,isWithinOneRotation, rotatePermutation, whichRotation } from "../../shuffle/utils";
import { updateStatistics } from "./updateStatistics";

/** 
 * applyReportsStf:
 * applies the guarantees extrinsic as per jam gp 11.2-11.5
 *
 * 1) we clone the prestate so we can mutate freely
 * 2) we build and rotate two permutations (current and previous), which map each validator to a core
 *    - builds base permutations using {@link getPermutationSeed}
 *    - rotates them using {@link rotatePermutation}
 * 3) we collect any new packages from the guarantees
 * 4) we check for no empty guarantees list; if empty, we skip changes
 * 5) for each guarantee, we check dependencies and block references
 *    - checks against recent blocks using {@link inRecentBlocksOrNew}
 *    - finds export roots using {@link findExportsRoot}
 * 6) we ensure the report slot is within one rotation of the block slot
 *    - uses {@link isWithinOneRotation} to validate slot range
 * 7) we verify no duplicate packages, and that the core index is valid
 *    - checks core bounds against {@link CORES_COUNT}
 * 8) we ensure anchor blocks, state roots, and mmr roots are recent and correct
 *    - uses {@link superPeaks} for mmr validation
 * 9) we ensure the reported items do not exceed gas or output size limits
 *    - verifies gas limits using {@link TOTAL_ACCUMULATE_GAS}
 * 10) we verify signatures, ensuring each validator is assigned to the correct core
 *    - checks validator assignment against rotated permutations
 *    - verifies signature using {@link verifyReportSignature}
 * 11) if all checks pass, we add the work package to the reported list
 * 12) we update avail_assignments for the core that was guaranteed
 * 13) we produce an output object with the reported items and final list of reporters, and return the updated state
 * 
 * 
 * @see {@link getPermutationSeed}
 * @see {@link rotatePermutation}
 * @see {@link isWithinOneRotation}
 * @see {@link verifyReportSignature}
 * @see {@link inRecentBlocksOrNew}
 * @see {@link findExportsRoot}
 * @see {@link CORES_COUNT}
 * @see {@link TOTAL_ACCUMULATE_GAS}
 * @see {@link superPeaks}
 * @see [Report 38 Conformance Tests](../../__tests__/stf/conformance/reportConformance.test.ts) 
*/

export async function applyReportsStf( preState: ReportsState, input: ReportsInput): 
Promise<{ output: ReportsOutput; postState: ReportsState; }> {

  // 1) Clone preState
  const postState = structuredClone(preState) as ReportsState;
  normalizeGasFields(postState);

  
  const seenPkgHashes = new Set<string>();
  const newPackages: Map<string, { exportsRoot: Uint8Array }> = new Map(); 
  
  // 2) Verifying validator assigment to cores: 
  // Build the base curr or prev permutations:
  //  check if the previous rotation is in the same epoch
  //  if not we produce a differentn permutation with η′3, λ′
  //  if it is we use entropy[2] seed

  let entropy = preState.entropy;
  let baseCurr: number[] = [];
  let basePrev: number[] = [];

  if ( isPrevRotationInSameEpoch(input.slot, ROTATION_PERIOD, EPOCH_LENGTH) ) {

    // same epoch we use entropy[2] seed
    basePrev = getPermutationSeed(
      entropy[2], preState.prev_validators.length, CORES_COUNT
    );    
    
    console.log("same epoch baseCurr", convertToReadableFormat(baseCurr));
  } else {
      // different epoch => (11.22) => (η′3, λ′)
      // lambda is old validator set and η′3 is entropy[3] seed
      basePrev = getPermutationSeed(entropy[3],preState.prev_validators.length, CORES_COUNT);  
  }
 
  console.log("basePrev", convertToReadableFormat(basePrev));

  const history = postState.recent_blocks.history;
  baseCurr = getPermutationSeed(
    entropy[2],
    preState.curr_validators.length,
    CORES_COUNT
  );

  console.log("baseCurr", convertToReadableFormat(baseCurr));


  // 3) Now we do the “slot-based” rotation for the current epoch set:
  const rotatedCurr = rotatePermutation(baseCurr, input.slot,
    EPOCH_LENGTH,
    ROTATION_PERIOD,
    CORES_COUNT
  );

  // 4) For the previous epoch set, we do the rotation but for (slot - ROTATION_PERIOD):
  const rotatedPrev = rotatePermutation(basePrev, input.slot - ROTATION_PERIOD,
    EPOCH_LENGTH,
    ROTATION_PERIOD,
    CORES_COUNT
  );

  // console.log("rotatedCurr", convertToReadableFormat(rotatedCurr));
  // console.log("rotatedPrev", convertToReadableFormat(rotatedPrev));


  if (!input.guarantees || input.guarantees.length === 0) {
    // no changes to state 
    return { output: null, postState: preState };
  }


  // we need to loop through to get a map of the new packages before looping through again after.
  for (const g of input.guarantees) {
    const pkgHash = toHex(g.report.package_spec.hash);
    const exportsRoot = g.report.package_spec.exports_root;
    newPackages.set(pkgHash, { exportsRoot });
  }
  const reported: SegmentItem[] = [];
  const reporterItems: ReporterItem[] = [];

  let finalReporters: Uint8Array[] = [];

  for (let i = 1; i < input.guarantees.length; i++) {
    if (input.guarantees[i - 1].report.core_index >= input.guarantees[i].report.core_index) {
      return {
        output: { err: ErrorCode.OUT_OF_ORDER_GUARANTEE },
        postState: preState,
      };
    }
  }

  // 0)
  for (const guarantee of input.guarantees) {
    const { report, slot, signatures } = guarantee;
    const core = report.core_index;
    console.log(`[reports] processing guarantee: core=${core} slot=${slot} sigs=${signatures.length}`);

    if (guarantee.signatures.length < 2) {
      console.log(`[reports] REJECT: INSUFFICIENT_GUARANTEES (${guarantee.signatures.length} < 2)`);
      return {
        output: { err: ErrorCode.INSUFFICIENT_GUARANTEES },
        postState: preState,
      };
    }

    // i) For each prerequisite p => if p not in newPackages or chain => fail
    for (const prereqHashRaw of guarantee.report.context.prerequisites) {
      const prereqHash = toHex(prereqHashRaw);
      if (!inRecentBlocksOrNew(prereqHash, postState.recent_blocks.history, newPackages)) {
        console.log(`[reports] REJECT: DEPENDENCY_MISSING prereq=${prereqHash.slice(0,20)}`);
  console.log("[reports] REJECT: DEPENDENCY_MISSING");       return { output: { err: ErrorCode.DEPENDENCY_MISSING }, postState: preState };
      }
    }

    // ii) For each segment root reference => same logic
    for (const seg of guarantee.report.segment_root_lookup) {
      const segWph = toHex(seg.work_package_hash);

      if (!inRecentBlocksOrNew(segWph, history, newPackages)) {
  console.log("[reports] REJECT: SEGMENT_ROOT_LOOKUP_INVALID");       return { output: { err: ErrorCode.SEGMENT_ROOT_LOOKUP_INVALID }, postState: preState };
      }
      // also compare the exportsRoot
      const known = findExportsRoot(segWph, history, newPackages);
      if (!known || !arrayEqual(known, toBytes(seg.segment_tree_root))) {
  console.log("[reports] REJECT: SEGMENT_ROOT_LOOKUP_INVALID");       return { output: { err: ErrorCode.SEGMENT_ROOT_LOOKUP_INVALID }, postState: preState };
      }
    }

    // 1)  check if report slot is within one rotation of the input slot => REPORT_EPOCH_BEFORE_LAST
    if (!isWithinOneRotation(slot, input.slot, ROTATION_PERIOD)) {
      console.log(`[reports] REJECT: REPORT_EPOCH_BEFORE_LAST slot=${slot} blockSlot=${input.slot}`);
      return {
        output: { err: ErrorCode.REPORT_EPOCH_BEFORE_LAST },
        postState: preState
      };
    }

    // 2) Convert the "report.package_spec.hash" => a consistent hex string
    let pkgHashBytes = report.package_spec.hash;
    if (typeof pkgHashBytes === "string") {
      pkgHashBytes = hexStringToBytes(pkgHashBytes);
    }
    const pkgHashStr = toHex(pkgHashBytes);

    //i) check if package already in extrinsic => DUPLICATE_PACKAGE
    if (seenPkgHashes.has(pkgHashStr)) {
console.log("[reports] REJECT: DUPLICATE_PACKAGE");       return { output: { err: ErrorCode.DUPLICATE_PACKAGE }, postState: preState };
    }

    // ii) check if it’s in recent blocks => DUPLICATE_PACKAGE
    if (alreadyInRecentBlocks(pkgHashBytes, history)) {
console.log("[reports] REJECT: DUPLICATE_PACKAGE");       return { output: { err: ErrorCode.DUPLICATE_PACKAGE }, postState: preState };
    }

    // If not, record it
    seenPkgHashes.add(pkgHashStr);

    // 3) Check core is in range => (11.23)
    if (core < 0 || core >= CORES_COUNT) {
console.log("[reports] REJECT: BAD_CORE_INDEX");       return { output: { err: ErrorCode.BAD_CORE_INDEX }, postState: preState };
    }

    const existing = postState.avail_assignments[core];
    if (existing) {
      if (slot < existing.timeout + TIMEOUT) {
       console.log("[reports] REJECT: CORE_ENGAGED");       return { output: { err: ErrorCode.CORE_ENGAGED }, postState: preState };
      }
    }

    //4) check anchor not recent => (11.33) context.anchor
    // we need to check the `recent_blocks` if `anchor` being the `header_hash` sits in it.
    const anchor = report.context.anchor;
    const pool = postState.recent_blocks.history;
    const anchorIdx = pool.findIndex(b => arrayEqual(b.header_hash, anchor));

    if (anchorIdx < 0 || anchorIdx > MAX_BLOCKS_HISTORY ) {
      console.log("[reports] REJECT: ANCHOR_NOT_RECENT");       return { output: { err: ErrorCode.ANCHOR_NOT_RECENT }, postState: preState };
    } 

    // 4b) lookup-anchor recency and existence (eq. 11.34 & 11.35)
    const lookupHash = report.context.lookup_anchor;
    const lookupSlot = report.context.lookup_anchor_slot;

    if (!lookupHash || lookupSlot === undefined || lookupSlot === null) {
      console.log("[reports] REJECT: LOOKUP_ANCHOR_NOT_RECENT");       return { output: { err: ErrorCode.LOOKUP_ANCHOR_NOT_RECENT }, postState: preState };
    }

    // recency: xt >= HT − L  =>  input.slot - lookupSlot <= L
    if (input.slot - lookupSlot > LOOKUP_ANCHOR_MAX_AGE) {
      console.log("[reports] REJECT: LOOKUP_ANCHOR_NOT_RECENT");       return { output: { err: ErrorCode.LOOKUP_ANCHOR_NOT_RECENT }, postState: preState };
    }

    const hasLuHeader =history.some(b => arrayEqual(b.header_hash, lookupHash));

    if (!hasLuHeader) {
      console.log("[reports] REJECT: LOOKUP_ANCHOR_NOT_RECENT");       return { output: { err: ErrorCode.LOOKUP_ANCHOR_NOT_RECENT }, postState: preState };
    }

    // 5)  check if reports are in ascending order and unique => (11.24) and (11.23)
    // NOT_SORTED_OR_UNIQUE_GUARANTORS
    if (!areSortedAndUniqueByValidatorIndex(signatures)) {
      return {
        output: { err: ErrorCode.NOT_SORTED_OR_UNIQUE_GUARANTORS },
        postState,
      };
    }

    // 6) check if core is authorized
    const authHash = report.authorizer_hash;
    const authPool = postState.auth_pools[core]; 
    const idx = authPool.findIndex(h => arrayEqual(h, authHash));
    if (idx < 0) {
      console.log("[reports] REJECT: CORE_UNAUTHORIZED");       return { output: { err: ErrorCode.CORE_UNAUTHORIZED }, postState: preState };
    }
    // GP 8.2: auth hash removal happens in Authorizations step (after accumulate), not here

    // 7) check if report slot is in the future => 
    // FUTURE_REPORT_SLOT
    if (slot > input.slot) {
      console.log("[reports] REJECT: FUTURE_REPORT_SLOT");       return { output: { err: ErrorCode.FUTURE_REPORT_SLOT }, postState: preState };
    }


    // 8) check if prereqs and segment root lookups are within limits
    const prereqs = report.context.prerequisites; 
    const segLookup = report.segment_root_lookup; 
    if (prereqs.length + segLookup.length > 8) {
      console.log("[reports] REJECT: TOO_MANY_DEPENDENCIES");       return { output: { err: ErrorCode.TOO_MANY_DEPENDENCIES }, postState: preState };
    }

    // 8b) GP 11.7: work report must have at least one result
    if (report.results.length === 0) {
      console.log("[reports] REJECT: MISSING_WORK_RESULTS");       return { output: { err: ErrorCode.MISSING_WORK_RESULTS }, postState: preState };
    }

    let totalGas = 0;  // Gas usage => 11.30
    let totalOutputSize = 0; // for 11.8 => for checking "WORK_REPORT_TOO_BIG"

      // 9) check items in report results => (11.8), (11.30), (11.42)
    for (const item of report.results) {
      
      // i) 
      // 11.8 => measure size of the "successful output" if any
      if (item.result && 'ok' in item.result) {
        // Suppose item.result.ok is a Uint8Array or string => get length
        const outLen = (typeof item.result.ok === "string")
          ? hexStringToBytes(item.result.ok).length
          : item.result.ok.length;
        totalOutputSize += outLen;
      }

      // (11.8) => if totalOutputSize + length(report.auth_output) > WR => WORK_REPORT_TOO_BIG
      let authOutSize = 0;
      if (report.auth_output) {
        authOutSize = (typeof report.auth_output === "string")
          ? hexStringToBytes(report.auth_output).length
          : report.auth_output.length;
      }

      if (totalOutputSize + authOutSize > MAX_WORK_SIZE) {
        console.log("[reports] REJECT: WORK_REPORT_TOO_BIG");       return { output: { err: ErrorCode.WORK_REPORT_TOO_BIG }, postState: preState };
      }

      // ii) check service ID is correct => BAD_SERVICE_ID
      const svcId = postState.accounts.find(s => s.id === item.service_id);
      if (!svcId) {
        console.log("[reports] REJECT: BAD_SERVICE_ID");       return { output: { err: ErrorCode.BAD_SERVICE_ID }, postState: preState };
      }

      const service = svcId.data.service;
      // iii) (11.30) => check item.gas >= svcId.data.service.min_item_gas
      if (item.accumulate_gas < service.min_item_gas) {
        console.log("[reports] REJECT: SERVICE_ITEM_GAS_TOO_LOW");       return { output: { err: ErrorCode.SERVICE_ITEM_GAS_TOO_LOW }, postState: preState };
      }
      totalGas += Number(item.accumulate_gas); // TODO, fix this for full bigint range. If we make total gas 0n then it fails on conformance vectors. 

      // iv) 11.30 => if totalGas > GA => WORK_REPORT_GAS_TOO_HIGH
      if (totalGas > TOTAL_ACCUMULATE_GAS) {
        console.log("work report gas too high", toHex(guarantee.report.package_spec.hash));
        console.log("[reports] REJECT: WORK_REPORT_GAS_TOO_HIGH");       return { output: { err: ErrorCode.WORK_REPORT_GAS_TOO_HIGH }, postState: preState };
      }

      // console.log("item.code_hash line 254", item.code_hash, service.code_hash);
      // v)check code hash is correct (11.42) 
      // BAD_CODE_HASH
      if (!arrayEqual(item.code_hash, service.code_hash)) {
        console.log("[reports] REJECT: BAD_CODE_HASH");       return { output: { err: ErrorCode.BAD_CODE_HASH }, postState: preState };
      }

      // console.log("item.code_hash line 261", item.code_hash, service.code_hash);
      // vi) 
      const foundBlock = history[anchorIdx];      
      // check that state is equal to the anchor id in the block
      if (!arrayEqual(report.context.state_root, foundBlock.state_root)) {
        console.log(`[reports] REJECT: BAD_STATE_ROOT report.context.state_root=${toHex(report.context.state_root).slice(0,20)} foundBlock.state_root=${toHex(foundBlock.state_root).slice(0,20)} anchorIdx=${anchorIdx}`);       return { output: { err: ErrorCode.BAD_STATE_ROOT }, postState: preState };
      }

      
      const expectedBeefy = foundBlock.beefy_root;;

      // vii)
      if (!arrayEqual(report.context.beefy_root, expectedBeefy)) {
        return {
          output: { err: ErrorCode.BAD_BEEFY_MMR_ROOT }, 
          postState: preState
        };
      }
    }

    // check which rotation the report is in
    const rotation = whichRotation(slot, input.slot, ROTATION_PERIOD);

    // 10) "credentials" aka signatures... 
    // check each signature is correct, and that validator is assigned to `core` either in current or prior rotation
    for (const sig of signatures) {
      const { validator_index, signature } = sig;

      let signatureBytes: Uint8Array = (typeof signature === "string")
        ? new Uint8Array(hexStringToBytes(signature))
        : signature;
      // (i) Basic range check for validator_index

      if (validator_index < 0 || validator_index >= VALIDATOR_COUNT) {
        console.log("[reports] REJECT: BAD_VALIDATOR_INDEX");       return { output: { err: ErrorCode.BAD_VALIDATOR_INDEX }, postState: preState };
      }

      // (ii) Based on rotation, select the appropriate validator set
      let pubEdKey: Ed25519Public | null = null;
      let set: "curr" | "prev";

      if (rotation === "curr") {
        if (validator_index >= postState.curr_validators.length) {
          console.log("[reports] REJECT: BAD_VALIDATOR_INDEX");       return { output: { err: ErrorCode.BAD_VALIDATOR_INDEX }, postState: preState };
        }
        set = "curr";
        pubEdKey = postState.curr_validators[validator_index].ed25519;

        const offendersHex = new Set(postState.offenders.map(toHex));

        const pubEdKeyHex = (typeof pubEdKey === "string" || pubEdKey instanceof String)
          ? pubEdKey.toLowerCase()
          : toHex(pubEdKey);

        if (offendersHex.has(pubEdKeyHex)) {
          console.log("[reports] REJECT: BANNED_VALIDATOR");       return { output: { err: ErrorCode.BANNED_VALIDATOR }, postState: preState };
        }

        // check assigned core in currPerm
        const reportCoreIndex = report.core_index
        const assignedCoreIndex = rotatedCurr[validator_index];
        console.log("rotation check assigned curr", { assignedCoreIndex, reportCoreIndex });

        // TODO: COMMENTED OUT FOR NOW until we can confirm if test vectors for verifying assignments
        // is correct. 
        if (assignedCoreIndex !== report.core_index) {
          console.log("assignedCoreIndex !== report.core_index",{ assignedCoreIndex, reportCoreIndex});
          console.log("[reports] REJECT: WRONG_ASSIGNMENT");       return { output: { err: ErrorCode.WRONG_ASSIGNMENT }, postState: preState };
        }

      } else if (rotation === "prev") {
        // 11.22
        const guaranteeEpoch = Math.floor(slot / EPOCH_LENGTH);
        const blockEpoch = Math.floor(input.slot / EPOCH_LENGTH);
        const usePrevValidators = guaranteeEpoch !== blockEpoch;

        if (usePrevValidators) {
          if (validator_index >= postState.prev_validators.length) {
            console.log("[reports] REJECT: BAD_VALIDATOR_INDEX");       return { output: { err: ErrorCode.BAD_VALIDATOR_INDEX }, postState: preState };
          }
          set = "prev";
          pubEdKey = postState.prev_validators[validator_index].ed25519;
        } else {
          if (validator_index >= postState.curr_validators.length) {
            console.log("[reports] REJECT: BAD_VALIDATOR_INDEX");       return { output: { err: ErrorCode.BAD_VALIDATOR_INDEX }, postState: preState };
          }
          set = "curr";
          pubEdKey = postState.curr_validators[validator_index].ed25519;
        }

        console.log("rotation check prevPerm", convertToReadableFormat(basePrev));

        const assignedCoreIndex = rotatedPrev[validator_index];
        if (assignedCoreIndex !== report.core_index) {
          console.log("[reports] REJECT: WRONG_ASSIGNMENT");       return { output: { err: ErrorCode.WRONG_ASSIGNMENT }, postState: preState };
        }
      } else if (rotation === "too_old") {

        console.log("rotation check report slot too old", slot, "input slot", input.slot);
        console.log("[reports] REJECT: REPORT_EPOCH_BEFORE_LAST");       return { output: { err: ErrorCode.REPORT_EPOCH_BEFORE_LAST }, postState: preState };
      } else {
        console.log("[reports] REJECT: WRONG_ASSIGNMENT");       return { output: { err: ErrorCode.WRONG_ASSIGNMENT }, postState: preState };
      }

      reporterItems.push({ validatorIndex: validator_index, pubEdKey, set });

      if (typeof pubEdKey === "string") {
        pubEdKey = new Uint8Array(hexStringToBytes(pubEdKey));
      }

      if (pubEdKey.length !== 32 || signatureBytes.length !== 64) {
        console.log("bad signature length", pubEdKey.length, signatureBytes.length);
        console.log("[reports] REJECT: BAD_SIGNATURE");       return { output: { err: ErrorCode.BAD_SIGNATURE }, postState: preState };
      }

      const isVerified = await verifyReportSignature(report, signatureBytes, pubEdKey);

      if (!isVerified) {
        console.log("bad signature in ", sig.validator_index, toHex(sig.signature));
        console.log("[reports] REJECT: BAD_SIGNATURE");       return { output: { err: ErrorCode.BAD_SIGNATURE }, postState: preState };
      }
      // (TODO: add an assignment check via a whichCore function for WRONG_ASSIGNMENT. Requires Fisher Yates Shuffle algorithm)
    }

    finalReporters = finalizeReporters(reporterItems);
    console.log("finalReporters", convertToReadableFormat(finalReporters));

    // 11) If the entire guarantee is good, push to "reported"
    reported.push({
      work_package_hash: pkgHashBytes,
      segment_tree_root: report.package_spec.exports_root
    });

    reported.sort((a, b) => {
      // compare two hex strings or Buffer compares.
      // Conformance test `high_work_report_gas-1.json` has two reported reports
      // and they appear to be ordered by the work_package_hash
      return toHex(a.work_package_hash).localeCompare(toHex(b.work_package_hash));
    });

    // 12) Update avail_assignments for this core
    postState.avail_assignments[report.core_index] = {
      report,
      timeout: input.slot
    };

    // 13) TODO update cores_statistics and services_statistics
    // update 
    updateStatistics(report, signatures.length, postState);
  } 

  const outputData = {
    reported,
    reporters: finalReporters
  };

  // 13) Update state
  return { output: { ok: outputData }, postState };
}