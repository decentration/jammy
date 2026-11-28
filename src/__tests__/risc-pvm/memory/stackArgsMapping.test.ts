import { checkAccess, createPageTable, mapPages } from "../../../risc-pvm/interpreter/memory";
import { ARGS_BASE, STACK_START, STACK_TOP, ZZ } from "../../../risc-pvm/interpreter/host/consts";

describe("A.7 high-bands access rules", () => {
  test("panic zone < 2^16 is blocked", () => {
    const pt = createPageTable(1);
    // any addr below ZZ (2^16) returns 0 (bad page)
    expect(checkAccess(pt, ZZ - 1, 1, false)).toBe(0);
    expect(checkAccess(pt, ZZ - 1, 1, true)).toBe(0);
  });

  // GP A.42: the high zone has no implicit bands; only pages mapped for the stack (R/W)
  // and the arguments (R) are accessible.
  test("high zone is inaccessible unless mapped", () => {
    const pt = createPageTable(1);
    expect(checkAccess(pt, STACK_START + 8, 16, false)).toBeDefined();
    expect(checkAccess(pt, STACK_TOP - 8, 8, true)).toBeDefined();
    expect(checkAccess(pt, ARGS_BASE + 32, 64, false)).toBeDefined();
  });

  test("mapped args pages allow R only, deny W", () => {
    const pt = createPageTable(1);
    const argsStart = ARGS_BASE + ZZ; // 2^32 - ZZ - ZI
    mapPages(pt, argsStart >>> 12, (argsStart >>> 12) + 1, { read: true, write: false });
    expect(checkAccess(pt, argsStart + 32, 64, false)).toBeUndefined();
    expect(checkAccess(pt, argsStart + 32, 64, true)).toBeDefined();
    expect(checkAccess(pt, argsStart + 4095, 2, false)).toBeDefined();
  });
});
