import fs from "fs";
import path from "path";
import { applyAuthorizationsStf } from "../../../stf/authorizations/applyAuthorizationsStf";
import { convertToReadableFormat } from "../../../utils";
import { CHAIN_TYPE, JAM_TEST_VECTORS } from "../../../consts";

describe("Authorizations STF conformance", () => {

  const vectorDir = path.join(JAM_TEST_VECTORS, "stf", "authorizations", CHAIN_TYPE);
  const testFiles = fs.readdirSync(vectorDir).filter(f => f.endsWith(".json")).sort();

  testFiles.forEach((fileName) => {
    it(`should pass ${fileName}`, () => {
      // 1) Read JSON test vector

      const filePath = path.join(vectorDir, fileName);
      const rawJson = fs.readFileSync(filePath, "utf8");

      // 2) Parse top-level shape: { input, pre_state, output, post_state }
      const testVector = JSON.parse(rawJson);

      // 3) Extract fields from the test vector
      const input = testVector.input;
      const pre_state = testVector.pre_state;
      const expectedOutput = testVector.output;
      const expectedPostState = testVector.post_state;

      // 4) The Main Event... Apply the Authorizations STF
      const { output, postState } = applyAuthorizationsStf(pre_state, input);

      // 5) Compare results
      expect(output).toEqual(expectedOutput);
      expect(convertToReadableFormat(postState)).toEqual(
        convertToReadableFormat(expectedPostState)
      );
    });
  });
});
