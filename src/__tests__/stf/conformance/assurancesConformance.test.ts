import fs from "fs";
import path from "path";
import { applyAssurancesStf } from "../../../stf/assurances/applyAssurancesStf";
import { convertToReadableFormat } from "../../../utils";
import { CHAIN_TYPE, JAM_TEST_VECTORS } from "../../../consts";

describe("Assurances STF conformance", () => {
  const vectorDir = path.join(JAM_TEST_VECTORS, "stf", "assurances", CHAIN_TYPE);
  const testFiles = fs.readdirSync(vectorDir).filter(f => f.endsWith(".json")).sort();

  testFiles.forEach((fileName) => {
    it(`should pass ${fileName}`, async () => {
      // 1) Read JSON test vector from file
      const filePath = path.join(vectorDir, fileName);
      const rawJson = fs.readFileSync(filePath, "utf8");

      // 2) Parse the top-level shape { input, pre_state, output, post_state }
      const testVector = JSON.parse(rawJson);
      // console.log("testVector", testVector);
      // 3) Convert any "0x..." strings -> Uint8Array for input/pre_state/post_state
      const input = testVector.input;
      const pre_state = testVector.pre_state;
      const expectedOutput = testVector.output;
      const expectedPostState = testVector.post_state;

      // 4) Call the STF
      const { output, postState } = await applyAssurancesStf(pre_state, input);

      // 5) Compare results
      expect(output).toEqual(expectedOutput);
      expect(convertToReadableFormat(postState)).toEqual(expectedPostState);
    });
  });
});
