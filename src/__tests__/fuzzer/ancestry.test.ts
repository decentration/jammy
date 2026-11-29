/**
 * Tests for the fuzz-v1 ancestry feature and the lookup-anchor check it enables.
 * GP 5.3 (ancestor set A), GP 11.34-11.35 (lookup-anchor age and existence).
 */
import fs from 'fs';
import path from 'path';
import { describe, it, expect } from '@jest/globals';
import { applyReportsStf } from '../../stf/reports/applyReportsStf';
import { ErrorCode } from '../../stf/reports/types';
import { convertToReadableFormat, toHex } from '../../utils';
import { deepConvertHexToBytes } from '../../codecs';
import { CHAIN_TYPE, JAM_TEST_VECTORS, LOOKUP_ANCHOR_MAX_AGE } from '../../consts';
import { initAncestry, extendAncestry, inAncestry } from '../../ancestors/ancestry';
import { AncestorItem } from '../../ancestors/types';

const h = (b: number): Uint8Array => new Uint8Array(32).fill(b);
const item = (slot: number, b: number): AncestorItem => ({ slot, header_hash: h(b) });
const slots = (a: AncestorItem[]) => a.map(x => x.slot);

describe('Ancestry tracking (GP 5.3)', () => {
  it('adds the initial header when the supplied list lacks it', () => {
    const a = initAncestry([item(1, 1), item(2, 2)], item(3, 3), 24);
    expect(slots(a)).toEqual([1, 2, 3]);
    expect(inAncestry(a, 3, h(3))).toBe(true);
  });

  it('does not duplicate the initial header when supplied', () => {
    const a = initAncestry([item(1, 1), item(3, 3)], item(3, 3), 24);
    expect(slots(a)).toEqual([1, 3]);
  });

  it('keeps a header listed more than once only once, so it fills one of the L places', () => {
    const supplied = [item(1, 1), item(1, 1), item(2, 2), item(2, 2), item(3, 3)];
    expect(slots(initAncestry(supplied, item(4, 4), 4))).toEqual([1, 2, 3, 4]);
    // same slot with a different hash is a different header and stays
    const forked = initAncestry([item(2, 2), item(2, 9), item(2, 2)], item(3, 3), 24);
    expect(slots(forked)).toEqual([2, 2, 3]);
    expect(inAncestry(forked, 2, h(2)) && inAncestry(forked, 2, h(9))).toBe(true);
  });

  it('keeps at most L items, dropping the oldest', () => {
    let a = initAncestry([], item(0, 0), 4);
    for (let s = 1; s <= 6; s++) a = extendAncestry(a, item(s, s), 4);
    expect(slots(a)).toEqual([3, 4, 5, 6]);
    const supplied = Array.from({ length: 30 }, (_, i) => item(i, i));
    expect(initAncestry(supplied, item(29, 29), LOOKUP_ANCHOR_MAX_AGE).length).toBe(LOOKUP_ANCHOR_MAX_AGE);
  });

  it('follows the chain of the imported block on a fork', () => {
    const base = initAncestry([], item(0, 0), 24);
    const parent = extendAncestry(base, item(1, 1), 24);
    const head = extendAncestry(parent, item(2, 2), 24);
    // sibling of the head built on the same parent
    const sibling = extendAncestry(parent, item(2, 9), 24);
    expect(inAncestry(head, 2, h(2))).toBe(true);
    expect(inAncestry(sibling, 2, h(2))).toBe(false);
    expect(inAncestry(sibling, 2, h(9))).toBe(true);
    expect(slots(parent)).toEqual([0, 1]);
  });

  it('requires both slot and hash to match (GP 11.35)', () => {
    const a = [item(5, 5)];
    expect(inAncestry(a, 5, h(5))).toBe(true);
    expect(inAncestry(a, 6, h(5))).toBe(false);
    expect(inAncestry(a, 5, h(6))).toBe(false);
  });
});

describe('Reports STF lookup-anchor check with ancestry (GP 11.35)', () => {
  const file = path.join(JAM_TEST_VECTORS, 'stf', 'reports', CHAIN_TYPE, 'report_curr_rotation-1.json');
  const load = () => {
    const tv = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { tv, input: deepConvertHexToBytes(tv.input), pre: deepConvertHexToBytes(tv.pre_state) };
  };
  const lookupOf = (input: any) => {
    const ctx = input.guarantees[0].report.context;
    return { slot: Number(ctx.lookup_anchor_slot), hash: ctx.lookup_anchor as Uint8Array };
  };

  it('accepts a guarantee whose lookup anchor is in the ancestry', async () => {
    const { tv, input, pre } = load();
    const lu = lookupOf(input);
    input.ancestry = [item(1, 0xaa), { slot: lu.slot, header_hash: lu.hash }];
    const { output } = await applyReportsStf(pre, input);
    expect(convertToReadableFormat(output)).toEqual(tv.output);
  });

  it('rejects a guarantee whose lookup anchor is missing from the ancestry', async () => {
    const { input, pre } = load();
    input.ancestry = [item(1, 0xaa)];
    const { output } = await applyReportsStf(pre, input);
    expect(output).toEqual({ err: ErrorCode.LOOKUP_ANCHOR_NOT_RECENT });
  });

  it('rejects a lookup anchor present with a different slot', async () => {
    const { input, pre } = load();
    const lu = lookupOf(input);
    input.ancestry = [{ slot: lu.slot + 1, header_hash: lu.hash }];
    const { output } = await applyReportsStf(pre, input);
    expect(output).toEqual({ err: ErrorCode.LOOKUP_ANCHOR_NOT_RECENT });
  });

  it('skips the existence check without ancestry, so the recent blocks history is not consulted', async () => {
    const { tv, input, pre } = load();
    const lu = lookupOf(input);
    const anchor = toHex(input.guarantees[0].report.context.anchor);
    expect(toHex(lu.hash)).not.toBe(anchor);
    pre.recent_blocks.history = pre.recent_blocks.history.filter((b: any) => toHex(b.header_hash) !== toHex(lu.hash));

    // without ancestry: a lookup anchor absent from the recent blocks history is accepted
    const without = await applyReportsStf(structuredClone(pre), structuredClone(input));
    expect(convertToReadableFormat(without.output)).toEqual(tv.output);

    input.ancestry = [{ slot: lu.slot, header_hash: lu.hash }];
    const withAncestry = await applyReportsStf(pre, input);
    expect(convertToReadableFormat(withAncestry.output)).toEqual(tv.output);
  });

  it('still rejects a lookup anchor older than L without ancestry (GP 11.34)', async () => {
    const { input, pre } = load();
    const ctx = input.guarantees[0].report.context;
    ctx.lookup_anchor_slot = input.slot - LOOKUP_ANCHOR_MAX_AGE - 1;
    expect(input.ancestry).toBeUndefined();
    const { output } = await applyReportsStf(pre, input);
    expect(output).toEqual({ err: ErrorCode.LOOKUP_ANCHOR_NOT_RECENT });
  });

  it('still rejects a lookup anchor older than L when it is in the ancestry (GP 11.34)', async () => {
    const { input, pre } = load();
    const ctx = input.guarantees[0].report.context;
    ctx.lookup_anchor_slot = input.slot - LOOKUP_ANCHOR_MAX_AGE - 1;
    input.ancestry = [{ slot: Number(ctx.lookup_anchor_slot), header_hash: ctx.lookup_anchor }];
    const { output } = await applyReportsStf(pre, input);
    expect(output).toEqual({ err: ErrorCode.LOOKUP_ANCHOR_NOT_RECENT });
  });
});
