import fs from "fs";
import path from "path";
import { convertToReadableFormat } from "../../../utils";
import { applyPreimagesStf } from "../../../stf/preimages/applyPreimagesStf";
import { deepConvertHexToBytes } from "../../../codecs";
import { CHAIN_TYPE, JAM_TEST_VECTORS } from "../../../consts";

// Convert test vector field names to STF internal names.
function convertStateToStf(state: any): any {
  return {
    ...state,
    accounts: (state.accounts || []).map((acc: any) => ({
      ...acc,
      data: {
        preimages: acc.data.preimage_blobs || acc.data.preimages || [],
        lookup_meta: acc.data.preimage_requests || acc.data.lookup_meta || [],
      },
    })),
  };
}

// Convert STF output field names back to test vector names for comparison.
function convertStateToVector(state: any): any {
  return {
    ...state,
    accounts: (state.accounts || []).map((acc: any) => ({
      ...acc,
      data: {
        preimage_blobs: acc.data.preimages || acc.data.preimage_blobs || [],
        preimage_requests: acc.data.lookup_meta || acc.data.preimage_requests || [],
      },
    })),
  };
}

describe("Preimages STF conformance", () => {
  const vectorDir = path.join(JAM_TEST_VECTORS, "stf", "preimages", CHAIN_TYPE);
  const testFiles = fs.readdirSync(vectorDir).filter(f => f.endsWith(".json")).sort();

  testFiles.forEach((fileName) => {
    it(`should pass ${fileName}`, () => {
      const filePath = path.join(vectorDir, fileName);
      const rawJson = fs.readFileSync(filePath, "utf8");

      const { input, pre_state, output, post_state } = JSON.parse(rawJson);
      const inputBytes = deepConvertHexToBytes(input);
      const pre_stateConverted = convertStateToStf(deepConvertHexToBytes(pre_state));

      const { output: stfOutput, postState } = applyPreimagesStf(pre_stateConverted, inputBytes);

      expect(convertToReadableFormat(stfOutput)).toEqual(output);
      expect(convertToReadableFormat(convertStateToVector(postState))).toEqual(post_state);
    });
  });
});
