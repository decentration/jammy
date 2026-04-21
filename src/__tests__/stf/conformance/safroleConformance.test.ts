import fs from "fs";
import path from "path";
import { applySafroleStf } from "../../../stf/safrole/applySafroleStf";
import { convertToReadableFormat } from "../../../utils";
import { deepConvertHexToBytes } from "../../../codecs";
import { loadTrustedSetup } from "c-kzg";
import { CHAIN_TYPE, JAM_TEST_VECTORS } from "../../../consts";

beforeAll(() => {
  loadTrustedSetup(0);
});

describe("Safrole STF conformance", () => {
  const vectorDir = path.join(JAM_TEST_VECTORS, "stf", "safrole", CHAIN_TYPE);
  const testFiles = fs.readdirSync(vectorDir).filter(f => f.endsWith(".json")).sort();

  testFiles.forEach((fileName) => {
    it(`should pass ${fileName}`, () => {
      const filePath = path.join(vectorDir, fileName);
      const rawJson = fs.readFileSync(filePath, "utf8");

      const { input, pre_state, output, post_state } = JSON.parse(rawJson);
      const inputBytes = deepConvertHexToBytes(input);
      const pre_stateBytes = deepConvertHexToBytes(pre_state);

      const { output: stfOutput, postState } = applySafroleStf(pre_stateBytes, inputBytes);

      expect(convertToReadableFormat(stfOutput)).toEqual(output);
      expect(convertToReadableFormat(postState)).toEqual(post_state);

    });
  });
});
