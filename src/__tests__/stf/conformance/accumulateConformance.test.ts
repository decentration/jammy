import fs from "fs";
import path from "path";
import { applyAccumulateStf } from "../../../stf/accumulate/applyAccumulateStf";
import { convertToReadableFormat } from "../../../utils";
import { deepConvertHexToBytes } from "../../../codecs";
import { CHAIN_TYPE, JAM_TEST_VECTORS } from "../../../consts";

describe("Accumulate STF - conformance tests", () => {

    const vectorDir = path.join(JAM_TEST_VECTORS, "stf", "accumulate", CHAIN_TYPE);
    const testFiles = fs.readdirSync(vectorDir).filter(f => f.endsWith(".json")).sort();

    testFiles.forEach((fileName) => {
        it(`should pass ${fileName}`, async () => {
            // 1) Read JSON test vector from file
            const filePath = path.join(vectorDir, fileName);
            console.log("checking filePath", filePath);
            const rawJson = fs.readFileSync(filePath, "utf8");

            // 2) Parse the top-level shape { input, pre_state, output, post_state }
            const testVector = JSON.parse(rawJson);
            // console.log("testVector", testVector);

            // console.log("testVector", testVector);
            // 3) Convert any "0x..." strings -> Uint8Array for input/pre_state/post_state
            const input = deepConvertHexToBytes(testVector.input);
            const pre_state = deepConvertHexToBytes(testVector.pre_state);
            const expectedOutput = testVector.output;
            const expectedPostState = testVector.post_state;

            // 4) Call the STF
            const { output, postState } = await applyAccumulateStf(pre_state, input);

            // if output contains Uint8Arrays, convert them to hex strings
            const convertedOutput = convertToReadableFormat(output);

            // console.log("convertedOutput", convertedOutput);
            console.log("expectedOutput", JSON.stringify(expectedOutput, (key, value) =>
                typeof value === 'bigint' ? value.toString() + 'n' : value
                , 2));

            console.log("postState", convertToReadableFormat(postState));
            // 5) Compare results
            console.log("expectedPostState", JSON.stringify(expectedPostState, (key, value) =>
                typeof value === 'bigint' ? value.toString() + 'n' : value
                , 2));
            expect(convertedOutput).toEqual(expectedOutput);
            expect(convertToReadableFormat(postState)).toEqual(expectedPostState);
        }, 300000);
    });
});
