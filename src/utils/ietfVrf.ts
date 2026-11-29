/**
 * Bandersnatch IETF VRF verification (GP 3.8.2: V̄^m_k⟨c⟩, suite Bandersnatch_SHA-512_ELL2).
 * Used for the header seal HS and entropy source HV (GP 6.15-6.17).
 * Signature (96 bytes) = output point O (32) ‖ challenge c (32, LE) ‖ response s (32, LE).
 */
import { sha512 } from "@noble/hashes/sha512";

const P = 52435875175126190479447740508185965837690552500527637822603658699938581184513n; // base field
const R = 13108968793781547619861935127046491459309155893440570251786403306729687672801n; // prime subgroup order
const TE_A = P - 5n;
const TE_D = 45022363124591815672509500913686876175488063829319466900776701791074614335719n;
const GX = 18886178867200960497001835917649091219057080094937609519140440539760939937304n;
const GY = 19188667384257783945677642223292697773471335439753913231509108946878080696678n;
// Elligator 2 parameters of the birationally equivalent Montgomery curve
const MONT_B = 25465760566081946422412445027709227188579564747101592991722834452325077642517n;
const A_OVER_B = 22511181562295907836254750456843438087744031914659733450388350895537307167857n;
const ONE_OVER_B2 = 35484827650731063748396669747216844996598387089274032563585525486049249153249n;
const ELL2_Z = 5n;

const SUITE_ID = new TextEncoder().encode("Bandersnatch_SHA-512_ELL2");
const H2C_DST = new TextEncoder().encode("ECVRF_Bandersnatch_XMD:SHA-512_ELL2_RO_Bandersnatch_SHA-512_ELL2");

const md = (x: bigint): bigint => { const r = x % P; return r < 0n ? r + P : r; };
const pow = (b: bigint, e: bigint): bigint => {
  let r = 1n; b = md(b);
  while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; }
  return r;
};
const inv = (x: bigint): bigint => pow(x, P - 2n);
const isQr = (x: bigint): boolean => x === 0n || pow(x, (P - 1n) / 2n) === 1n;

// Tonelli-Shanks (P - 1 = 2^32 · q)
function sqrt(x: bigint): bigint | null {
  x = md(x);
  if (x === 0n) return 0n;
  if (!isQr(x)) return null;
  let q = P - 1n, s = 0n;
  while ((q & 1n) === 0n) { q >>= 1n; s++; }
  let z = 2n;
  while (isQr(z)) z++;
  let m = s, c = pow(z, q), t = pow(x, q), r = pow(x, (q + 1n) / 2n);
  while (t !== 1n) {
    let i = 0n, t2 = t;
    while (t2 !== 1n) { t2 = (t2 * t2) % P; i++; }
    const b = pow(c, 1n << (m - i - 1n));
    m = i; c = (b * b) % P; t = (t * c) % P; r = (r * b) % P;
  }
  return r;
}

type Pt = { x: bigint; y: bigint; z: bigint; t: bigint }; // extended twisted Edwards coordinates
const ID: Pt = { x: 0n, y: 1n, z: 1n, t: 0n };
const fromAffine = (x: bigint, y: bigint): Pt => ({ x, y, z: 1n, t: md(x * y) });

function add(p: Pt, q: Pt): Pt {
  const a = md(p.x * q.x), b = md(p.y * q.y), c = md(TE_D * md(p.t * q.t)), d = md(p.z * q.z);
  const e = md(md((p.x + p.y) * (q.x + q.y)) - a - b), f = md(d - c), g = md(d + c), h = md(b - TE_A * a);
  return { x: md(e * f), y: md(g * h), t: md(e * h), z: md(f * g) };
}
const neg = (p: Pt): Pt => ({ x: md(-p.x), y: p.y, z: p.z, t: md(-p.t) });
function mul(p: Pt, k: bigint): Pt {
  let r = ID;
  for (let i = BigInt(k.toString(2).length) - 1n; i >= 0n; i--) {
    r = add(r, r);
    if ((k >> i) & 1n) r = add(r, p);
  }
  return r;
}
const toAffine = (p: Pt): [bigint, bigint] => { const zi = inv(p.z); return [md(p.x * zi), md(p.y * zi)]; };

const leToBig = (b: Uint8Array): bigint => { let r = 0n; for (let i = b.length - 1; i >= 0; i--) r = (r << 8n) | BigInt(b[i]); return r; };
const beToBig = (b: Uint8Array): bigint => { let r = 0n; for (const x of b) r = (r << 8n) | BigInt(x); return r; };

// Arkworks compressed encoding: y little-endian, top bit set when x > -x
function encode(p: Pt): Uint8Array {
  const [x, y] = toAffine(p);
  const out = new Uint8Array(32);
  let v = y;
  for (let i = 0; i < 32; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  if (x > P - x) out[31] |= 0x80;
  return out;
}
function decode(b: Uint8Array): Pt | null {
  if (b.length !== 32) return null;
  const neg_x = (b[31] & 0x80) !== 0;
  const yb = Uint8Array.from(b); yb[31] &= 0x7f;
  const y = leToBig(yb);
  if (y >= P) return null;
  const y2 = md(y * y);
  const den = md(TE_A - TE_D * y2);
  if (den === 0n) return null;
  const r = sqrt(md((1n - y2) * inv(den)));
  if (r === null) return null;
  const [lo, hi] = r <= P - r ? [r, md(-r)] : [md(-r), r];
  const pt = fromAffine(neg_x ? hi : lo, y);
  // string_to_point outputs INVALID unless the point is in G, the prime-order subgroup
  // (suite Bandersnatch_SHA-512_ELL2, cofactor 4): require R·pt = identity
  const rp = mul(pt, R);
  return rp.x === 0n && rp.y === rp.z ? pt : null;
}

const concat = (...a: Uint8Array[]): Uint8Array => {
  const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0;
  for (const x of a) { o.set(x, p); p += x.length; } return o;
};

// RFC 9380 expand_message_xmd (SHA-512) as instantiated for 48-byte field elements
function expandXmd(msg: Uint8Array, n: number): Uint8Array {
  const dstPrime = concat(H2C_DST, Uint8Array.of(H2C_DST.length));
  const b0 = sha512(concat(new Uint8Array(48), msg, Uint8Array.of(n >> 8, n & 0xff), Uint8Array.of(0), dstPrime));
  let bi = sha512(concat(b0, Uint8Array.of(1), dstPrime));
  const out: Uint8Array[] = [bi];
  for (let i = 2; i <= Math.ceil(n / 64); i++) {
    bi = sha512(concat(b0.map((v, j) => v ^ bi[j]), Uint8Array.of(i), dstPrime));
    out.push(bi);
  }
  return concat(...out).slice(0, n);
}

function elligator2(u: bigint): Pt {
  const den = md(1n + ELL2_Z * u * u);
  const x1 = md(-A_OVER_B * inv(den === 0n ? 1n : den));
  const g = (x: bigint) => md(x * x * x + A_OVER_B * x * x + x * ONE_OVER_B2);
  const gx1 = g(x1);
  const x2 = md(-x1 - A_OVER_B);
  const qr = isQr(gx1);
  const x = qr ? x1 : x2;
  let y = sqrt(qr ? gx1 : g(x2))!;
  if (((y & 1n) === 1n) !== qr) y = md(-y);
  const s = md(x * MONT_B), t = md(y * MONT_B);
  const tv1 = md(s + 1n), tv2 = md(tv1 * t);
  if (tv2 === 0n) return fromAffine(0n, 1n);
  const tv2i = inv(tv2);
  return fromAffine(md(tv2i * tv1 * s), md(tv2i * t * md(s - 1n)));
}

// GP 3.8.2 / RFC 9380 hash_to_curve with the Elligator 2 map, then cofactor (4) clearing
function hashToCurve(data: Uint8Array): Pt {
  const u = expandXmd(data, 96);
  const p = add(elligator2(md(beToBig(u.slice(0, 48)))), elligator2(md(beToBig(u.slice(48, 96)))));
  return add(add(p, p), add(p, p));
}

function challenge(pts: Pt[], ad: Uint8Array): bigint {
  const h = sha512(concat(SUITE_ID, Uint8Array.of(2), ...pts.map(encode), ad, Uint8Array.of(0)));
  return beToBig(h.slice(0, 32)) % R;
}

/** true iff `signature` is a valid IETF VRF signature by `publicKey` on vrf input `input` with aux data `aux`. */
export function ietfVrfVerify(publicKey: Uint8Array, input: Uint8Array, aux: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== 96) return false;
  const y = decode(publicKey), o = decode(signature.slice(0, 32));
  if (!y || !o) return false;
  const c = leToBig(signature.slice(32, 64)) % R;
  const s = leToBig(signature.slice(64, 96));
  if (s >= R) return false;
  const h = hashToCurve(input);
  const u = add(mul(fromAffine(GX, GY), s), neg(mul(y, c)));
  const v = add(mul(h, s), neg(mul(o, c)));
  return challenge([y, h, o, u, v], aux) === c;
}
