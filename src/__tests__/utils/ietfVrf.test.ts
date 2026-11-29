import { ietfVrfVerify } from "../../utils/ietfVrf";

// Bandersnatch_SHA-512_ELL2 IETF VRF vectors, ark-ec-vrfs data/vectors/bandersnatch_sha-512_ell2_ietf.json
// sig = gamma ‖ proof_c ‖ proof_s
const VECTORS = [
  { pk: "a1b1da71cc4682e159b7da23050d8b6261eb11a3247c89b07ef56ccd002fd38b", alpha: "", ad: "",
    sig: "e7aa5154103450f0a0525a36a441f827296ee489ef30ed8787cff8df1bef223f" +
      "439fd9495643314fa623f2581f4b3d7d6037394468084f4ad7d8031479d9d101" +
      "828bedd2ad95380b11f67a05ea0a76f0c3fef2bee9f043f4dffdddde09f55c01" },
  { pk: "5ebfe047f421e1a3e1d9bbb163839812657bbb3e4ffe9856a725b2b405844cf3", alpha: "0a", ad: "",
    sig: "60f32f5ad3e9694b82ccc0a735edb2f940f757ab333cc5f7b0a41158b80f574f" +
      "8aa1c755a00a6a25bdecda197ee1b60a01e50787bd10aa976133f4c39179330e" +
      "18c74ffd67e6abc658e2d05ecd3101ddc0c33623823f2395538cf8d39e654f12" },
  { pk: "9d97151298a5339866ddd3539d16696e19e6b68ac731562c807fe63a1ca49506", alpha: "", ad: "0b8c",
    sig: "67a348e256d908eb695d15ee0d869efef2bcf9f0fea646e788f967abbc0464dd" +
      "aec4d1cf308cb4cb400190350e69f4fb309255aa738fff5a6ac4ced7538fce03" +
      "54e5d38a76f309ce63ca82465160abd8d75b78805a0b499e60c26436de4a8e01" },
  { pk: "dc2de7312c2850a9f6c103289c64fbd76e2ebd2fa8b5734708eb2c76c0fb2d99", alpha: "73616d706c65", ad: "",
    sig: "4d3e0524fc59374f1fdad8e471c695469b45ecf69c1de85c6c1230e888dd4cbe" +
      "b72598f235145a377911caa794ba85820173c4c49b7be3b05d847b2c753e0311" +
      "e8e34ad3131388a88eb7f80bd874f3421c378d4ad45911c4bc16e4cdc17b5716" },
  { pk: "decb0151cbeb49f76f10419ab6a96242bdc87baac8a474e5161123de4304ac29", alpha: "42616e646572736e6174636820766563746f72", ad: "",
    sig: "9508104b820469687488d83f729288d9f70fc0523318beff44a47da10d490b3c" +
      "ad6af59b4b84f18187c694ef374687d13517cb53508ff9dafa37d0c759e9601c" +
      "4c1269d9d161dabd082fc606af979eca7f6c3ab68e78261dc6fb9fbbb98c9704" },
  { pk: "decb0151cbeb49f76f10419ab6a96242bdc87baac8a474e5161123de4304ac29", alpha: "42616e646572736e6174636820766563746f72", ad: "1f42",
    sig: "9508104b820469687488d83f729288d9f70fc0523318beff44a47da10d490b3c" +
      "4fa53519bd9d17acae4d1021416557d11b84dd4670b563770c14eb98161eaa08" +
      "0f7f9bee9077427f547e69b919cf8d63823c14b20085fd9516768e0f5e3d3f0e" },
  { pk: "b0e1f208f9d6e5b310b92014ea7ef3011e649dab038804759f3766e01029d623", alpha: "42616e646572736e6174636820766563746f72", ad: "1f42",
    sig: "6d1dd583bea262323c7dc9e94e57a472e09874e435719010eeafae503c433f16" +
      "6dbeeab9648505fa6a95de52d611acfbb2febacc58cdc7d0ca45abd8c952ef12" +
      "ce7f4a2354a6c3f97aee6cc60c6aa4c4430b12ed0f0ef304b326c776618d7609" },
];

// vector-4 secret key: Y = sk·G + (0, −1) is on the curve but outside the prime-order subgroup;
// the proof was made for Y with an even c, so it satisfies U = s·G − c·Y without the subgroup check
const KEY_OUTSIDE_SUBGROUP = "25d218ced2d7af56089afad7663fc27b96a9e4d95f22c6eb3f9270b392abbf5a";
const SIG_OUTSIDE_SUBGROUP = "4d3e0524fc59374f1fdad8e471c695469b45ecf69c1de85c6c1230e888dd4cbe" +
  "fed9bd8ccc87cb7fac892c300403f16b93125e0fd5699c45412a337c43998618" +
  "71459fe0addcf819336ed386e612352e58ce7290aa601b89c169ab9219618316";

const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const flip = (b: Uint8Array, i: number) => { const c = Uint8Array.from(b); c[i] ^= 1; return c; };

describe("IETF VRF verify (Bandersnatch_SHA-512_ELL2)", () => {
  it.each(VECTORS.map((v, i) => [i + 1, v] as const))("accepts vector-%i", (_i, v) => {
    expect(ietfVrfVerify(hex(v.pk), hex(v.alpha), hex(v.ad), hex(v.sig))).toBe(true);
  });

  const v = VECTORS[3];
  it("rejects a bit flip in the proof", () => {
    expect(ietfVrfVerify(hex(v.pk), hex(v.alpha), hex(v.ad), flip(hex(v.sig), 64))).toBe(false);
    expect(ietfVrfVerify(hex(v.pk), hex(v.alpha), hex(v.ad), flip(hex(v.sig), 32))).toBe(false);
  });

  it("rejects a bit flip in the input", () => {
    expect(ietfVrfVerify(hex(v.pk), flip(hex(v.alpha), 0), hex(v.ad), hex(v.sig))).toBe(false);
  });

  it("rejects a bit flip in the key", () => {
    expect(ietfVrfVerify(flip(hex(v.pk), 0), hex(v.alpha), hex(v.ad), hex(v.sig))).toBe(false);
  });

  it("rejects a key outside the prime-order subgroup", () => {
    expect(ietfVrfVerify(hex(KEY_OUTSIDE_SUBGROUP), hex(v.alpha), hex(v.ad), hex(SIG_OUTSIDE_SUBGROUP))).toBe(false);
  });
});
