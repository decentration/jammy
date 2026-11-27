import { toLE } from "../../../risc-pvm/interpreter/instructions/helpers";
import { INFO_BYTES } from "../../../risc-pvm/interpreter/host/consts";
import { encodeInfoHelper } from "../../../risc-pvm/interpreter/host/helpers";
import { ServiceAccount } from "../../../risc-pvm/interpreter/host/types";

const zeroServiceAcc: ServiceAccount = {
  rootCodeHash : 0n,
  balance      : 0n,
  gasAccumulate: 0n,
  gasOnTransfer: 0n,
  storage      : new Map(),
  preimages    : new Map(),
  lookupStorage: new Map<string, Uint8Array>(),
  cores        : new Uint8Array(),
  selectorMap  : new Map()
} as const;

// GP 0.7.2 info layout (96 bytes):
//   a_c (32)  rootCodeHash
//   a_b (8)   balance
//   a_t (8)   threshold
//   a_g (8)   gasAccumulate
//   a_m (8)   gasOnTransfer
//   a_o (8)   storedOctets
//   a_i (4)   storageItems
//   a_f (8)   freeAllowance
//   a_r (4)   createdAt
//   a_a (4)   lastAccSlot
//   a_p (4)   parentId

describe("encodeInfoHelper", () => {
  it("all-zeros -> INFO_BYTES with default threshold", () => {
    const enc = encodeInfoHelper(zeroServiceAcc);
    expect(enc.length).toBe(INFO_BYTES);
    // Most bytes are zero except threshold (a_t at offset 40) which computes to BS=100
    // (GP 9.7: theta(a) = BS + BI*|a_s| + a_o - a_f = 100 + 0 + 0 - 0 = 100)
    const expected = new Uint8Array(INFO_BYTES);
    expected.set(toLE(100n, 8), 40); // threshold = BS = 100
    expect(enc).toEqual(expected);
  });

  it("encodes balance correctly as u64 LE at offset 32", () => {
    const BAL = 0xAABBCCDDEEFF0011n;
    const sa  = { ...zeroServiceAcc, balance: BAL };
    const enc = encodeInfoHelper(sa);

    // bytes 32-39 = balance (little-endian u64)
    expect(enc.slice(32, 40)).toEqual(toLE(BAL, 8));
  });

  it("encodes rootCodeHash into first 32 bytes", () => {
    const HASH = 0x1122334455667788n;
    const sa   = { ...zeroServiceAcc, rootCodeHash: HASH };
    const enc  = encodeInfoHelper(sa);

    // encodeInfoHelper writes rootCodeHash as big-endian hex bytes
    const hex = HASH.toString(16).padStart(64, '0');
    const ref = new Uint8Array(32);
    for (let i = 0; i < 32; i++) ref[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    expect(enc.slice(0, 32)).toEqual(ref);
  });

  it("encodes all remaining scalar fields", () => {
    const sa = {
      ...zeroServiceAcc,
      gasAccumulate: 0x123456789ABCDEFn,
      gasOnTransfer: 0x0fedcba987654321n,
      storedOctets:  42n,
      storageItems:  7,
      freeAllowance: 99n,
      createdAt:     1000,
      lastAccSlot:   2000,
      parentId:      3000,
    };
    const enc = encodeInfoHelper(sa);

    // a_g at offset 48
    expect(enc.slice(48, 56)).toEqual(toLE(sa.gasAccumulate, 8));
    // a_m at offset 56
    expect(enc.slice(56, 64)).toEqual(toLE(sa.gasOnTransfer, 8));
    // a_o at offset 64
    expect(enc.slice(64, 72)).toEqual(toLE(sa.storedOctets!, 8));
    // a_i at offset 72
    expect(enc.slice(72, 76)).toEqual(toLE(BigInt(sa.storageItems!), 4));
    // a_f at offset 76
    expect(enc.slice(76, 84)).toEqual(toLE(sa.freeAllowance!, 8));
    // a_r at offset 84
    expect(enc.slice(84, 88)).toEqual(toLE(BigInt(sa.createdAt!), 4));
    // a_a at offset 88
    expect(enc.slice(88, 92)).toEqual(toLE(BigInt(sa.lastAccSlot!), 4));
    // a_p at offset 92
    expect(enc.slice(92, 96)).toEqual(toLE(BigInt(sa.parentId!), 4));
  });
});
