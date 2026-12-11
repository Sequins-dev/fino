/**
 * internal:net/punycode — RFC 3492 Punycode encoder/decoder and Unicode UTS #46
 * IDNA processing (`domainToAscii` / `domainToUnicode`).
 *
 * Shared by WHATWG `URL` host serialization (`js/globals/url.ts`) and DNS wire
 * name encoding (`js/internal/net/dns-wire.ts`). Implements RFC 3492 Bootstring
 * encoding/decoding and Unicode Technical Standard #46 (Unicode 17.0.0)
 * compatibility processing, including fullwidth/ideographic label separator
 * mapping, character status & mapping tables, NFC normalization, `xn--`
 * decode-and-reverify validation, ContextJ (`CheckJoiners`), RFC 5893
 * (`CheckBidi`), hyphen checks (`CheckHyphens`), STD3 ASCII rules, and DNS
 * length verification (`VerifyDnsLength`).
 *
 * Useful references:
 * - RFC 3492 (Punycode): https://www.rfc-editor.org/rfc/rfc3492
 * - Unicode UTS #46 (IDNA Compatibility Processing): https://www.unicode.org/reports/tr46/
 * - WHATWG URL Standard §3.3 (IDNA): https://url.spec.whatwg.org/#idna
 * - RFC 5892 Appendix A (ContextJ): https://www.rfc-editor.org/rfc/rfc5892#appendix-A
 * - RFC 5893 (Right-to-Left Scripts for IDNA): https://www.rfc-editor.org/rfc/rfc5893
 *
 * @internal
 */

const BASE = 36;
const TMIN = 1;
const TMAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const DELIMITER = '-';
const MAX_INT = 0x7fffffff;
const MAX_CODE_POINT = 0x10ffff;
const ACE_PREFIX = 'xn--';

// ICU4C / WHATWG URL DoS limits against quadratic Punycode processing.
const PUNYCODE_DECODE_MAX_INPUT_LENGTH = 2000;
const PUNYCODE_ENCODE_MAX_INPUT_LENGTH = 1000;

/** Options controlling IDNA / UTS #46 domain processing. */
export interface IdnaEncodeOptions {
  /** Lowercase purely ASCII labels (used by WHATWG URL host normalization). */
  readonly lowercaseAscii?: boolean;
  /** UTS #46 CheckHyphens flag (default false, or true when `beStrict` is true). */
  readonly checkHyphens?: boolean;
  /** UTS #46 CheckBidi flag (default true). */
  readonly checkBidi?: boolean;
  /** UTS #46 CheckJoiners flag (default true). */
  readonly checkJoiners?: boolean;
  /** UTS #46 UseSTD3ASCIIRules flag (default false, or true when `beStrict` is true). */
  readonly useSTD3ASCIIRules?: boolean;
  /** UTS #46 VerifyDnsLength flag (default false, or true when `beStrict` is true). */
  readonly verifyDnsLength?: boolean;
  /** WHATWG URL §3.3 `beStrict` shorthand (enables CheckHyphens, UseSTD3ASCIIRules, VerifyDnsLength, lowercaseAscii). */
  readonly beStrict?: boolean;
}

/** Result of UTS #46 `tryDomainToUnicode()` processing. */
export interface IdnaUnicodeResult {
  readonly domain: string;
  readonly valid: boolean;
}

// ---------------------------------------------------------------------------
// Compact Unicode 17.0.0 UTS #46, ContextJ, and RFC 5893 tables
// ---------------------------------------------------------------------------
// V8 natively provides Unicode 17.0.0 `String.prototype.normalize('NFKC'/'NFC')`,
// `String.prototype.toLowerCase()`, and `\p{...}` General_Category regexes.
// The compact tables below store the exact Unicode 17.0.0 deltas so that every
// code point in U+0000..U+10FFFF matches IdnaMappingTable.txt, DerivedJoiningType.txt,
// DerivedCombiningClass.txt (Virama), and DerivedBidiClass.txt bit-for-bit.

const RE_UNASSIGNED_OR_PRIVATE = /^(?:\p{Cn}|\p{Cs}|\p{Co})$/u;
const RE_MARK = /^\p{M}/u;
const RE_MN_ME = /^(?:\p{Mn}|\p{Me})$/u;
const RE_MN_ME_CF = /^(?:\p{Mn}|\p{Me}|\p{Cf})$/u;

// Disallowed non-ASCII code points beyond Cn/Cs/Co (inclusive [start, end] pairs).
const UTS46_DISALLOWED_RANGES = new Uint32Array([
  0x80, 0x9f, 0x600, 0x605, 0x61c, 0x61c, 0x6dd, 0x6dd, 0x70f, 0x70f, 0x890, 0x891, 0x8e2, 0x8e2,
  0x1680, 0x1680, 0x200e, 0x200f, 0x2024, 0x2026, 0x2028, 0x202e, 0x2066, 0x2069, 0x2488, 0x249b,
  0x2ff0, 0x2fff, 0x31ef, 0x31ef, 0x33c2, 0x33c2, 0x33c7, 0x33c7, 0x33d8, 0x33d8, 0xfe12, 0xfe12,
  0xfe19, 0xfe19, 0xfe30, 0xfe30, 0xfe52, 0xfe52, 0xfff9, 0xfffd, 0x110bd, 0x110bd, 0x110cd,
  0x110cd, 0x13430, 0x1343f, 0x1f100, 0x1f100, 0xe0001, 0xe0001, 0xe0020, 0xe007f,
]);

// Ignored non-ASCII code points (inclusive [start, end] pairs).
const UTS46_IGNORED_RANGES = new Uint32Array([
  0xad, 0xad, 0x34f, 0x34f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180f, 0x200b, 0x200b, 0x2060,
  0x2064, 0x206a, 0x206f, 0x3164, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xfeff, 0xffa0, 0xffa0, 0x1bca0,
  0x1bca3, 0x1d173, 0x1d17a, 0xe0100, 0xe01ef,
]);

// Mapped code points whose UTS #46 mapping differs from NFC(NFKC(ch).toLowerCase())
// (excluding Cherokee linear blocks 0x13f8..0x13fd and 0xab70..0xabbf handled inline).
const UTS46_MAPPED_EXCEPTIONS = new Map<number, string>([
  [0x345, '\u03b9'],
  [0x37a, ' \u03b9'],
  [0x3f2, '\u03c3'],
  [0x1c80, '\u0432'],
  [0x1c81, '\u0434'],
  [0x1c82, '\u043e'],
  [0x1c83, '\u0441'],
  [0x1c84, '\u0442'],
  [0x1c85, '\u0442'],
  [0x1c86, '\u044a'],
  [0x1c87, '\u0463'],
  [0x1c88, '\ua64b'],
  [0x1f80, '\u1f00\u03b9'],
  [0x1f81, '\u1f01\u03b9'],
  [0x1f82, '\u1f02\u03b9'],
  [0x1f83, '\u1f03\u03b9'],
  [0x1f84, '\u1f04\u03b9'],
  [0x1f85, '\u1f05\u03b9'],
  [0x1f86, '\u1f06\u03b9'],
  [0x1f87, '\u1f07\u03b9'],
  [0x1f88, '\u1f00\u03b9'],
  [0x1f89, '\u1f01\u03b9'],
  [0x1f8a, '\u1f02\u03b9'],
  [0x1f8b, '\u1f03\u03b9'],
  [0x1f8c, '\u1f04\u03b9'],
  [0x1f8d, '\u1f05\u03b9'],
  [0x1f8e, '\u1f06\u03b9'],
  [0x1f8f, '\u1f07\u03b9'],
  [0x1f90, '\u1f20\u03b9'],
  [0x1f91, '\u1f21\u03b9'],
  [0x1f92, '\u1f22\u03b9'],
  [0x1f93, '\u1f23\u03b9'],
  [0x1f94, '\u1f24\u03b9'],
  [0x1f95, '\u1f25\u03b9'],
  [0x1f96, '\u1f26\u03b9'],
  [0x1f97, '\u1f27\u03b9'],
  [0x1f98, '\u1f20\u03b9'],
  [0x1f99, '\u1f21\u03b9'],
  [0x1f9a, '\u1f22\u03b9'],
  [0x1f9b, '\u1f23\u03b9'],
  [0x1f9c, '\u1f24\u03b9'],
  [0x1f9d, '\u1f25\u03b9'],
  [0x1f9e, '\u1f26\u03b9'],
  [0x1f9f, '\u1f27\u03b9'],
  [0x1fa0, '\u1f60\u03b9'],
  [0x1fa1, '\u1f61\u03b9'],
  [0x1fa2, '\u1f62\u03b9'],
  [0x1fa3, '\u1f63\u03b9'],
  [0x1fa4, '\u1f64\u03b9'],
  [0x1fa5, '\u1f65\u03b9'],
  [0x1fa6, '\u1f66\u03b9'],
  [0x1fa7, '\u1f67\u03b9'],
  [0x1fa8, '\u1f60\u03b9'],
  [0x1fa9, '\u1f61\u03b9'],
  [0x1faa, '\u1f62\u03b9'],
  [0x1fab, '\u1f63\u03b9'],
  [0x1fac, '\u1f64\u03b9'],
  [0x1fad, '\u1f65\u03b9'],
  [0x1fae, '\u1f66\u03b9'],
  [0x1faf, '\u1f67\u03b9'],
  [0x1fb2, '\u1f70\u03b9'],
  [0x1fb3, '\u03b1\u03b9'],
  [0x1fb4, '\u03ac\u03b9'],
  [0x1fb7, '\u1fb6\u03b9'],
  [0x1fbc, '\u03b1\u03b9'],
  [0x1fc2, '\u1f74\u03b9'],
  [0x1fc3, '\u03b7\u03b9'],
  [0x1fc4, '\u03ae\u03b9'],
  [0x1fc7, '\u1fc6\u03b9'],
  [0x1fcc, '\u03b7\u03b9'],
  [0x1ff2, '\u1f7c\u03b9'],
  [0x1ff3, '\u03c9\u03b9'],
  [0x1ff4, '\u03ce\u03b9'],
  [0x1ff7, '\u1ff6\u03b9'],
  [0x1ffc, '\u03c9\u03b9'],
  [0x3002, '.'],
  [0xff61, '.'],
  [0x1d6d3, '\u03c3'],
  [0x1d70d, '\u03c3'],
  [0x1d747, '\u03c3'],
  [0x1d781, '\u03c3'],
  [0x1d7bb, '\u03c3'],
]);

// Canonical_Combining_Class == Virama (9).
const VIRAMA_RANGES = new Uint32Array([
  0x94d, 0x94d, 0x9cd, 0x9cd, 0xa4d, 0xa4d, 0xacd, 0xacd, 0xb4d, 0xb4d, 0xbcd, 0xbcd, 0xc4d, 0xc4d,
  0xccd, 0xccd, 0xd3b, 0xd3c, 0xd4d, 0xd4d, 0xdca, 0xdca, 0xe3a, 0xe3a, 0xeba, 0xeba, 0xf84, 0xf84,
  0x1039, 0x103a, 0x1714, 0x1715, 0x1734, 0x1734, 0x17d2, 0x17d2, 0x1a60, 0x1a60, 0x1b44, 0x1b44,
  0x1baa, 0x1bab, 0x1bf2, 0x1bf3, 0x2d7f, 0x2d7f, 0xa806, 0xa806, 0xa82c, 0xa82c, 0xa8c4, 0xa8c4,
  0xa953, 0xa953, 0xa9c0, 0xa9c0, 0xaaf6, 0xaaf6, 0xabed, 0xabed, 0x10a3f, 0x10a3f, 0x11046,
  0x11046, 0x11070, 0x11070, 0x1107f, 0x1107f, 0x110b9, 0x110b9, 0x11133, 0x11134, 0x111c0, 0x111c0,
  0x11235, 0x11235, 0x112ea, 0x112ea, 0x1134d, 0x1134d, 0x113ce, 0x113d0, 0x11442, 0x11442, 0x114c2,
  0x114c2, 0x115bf, 0x115bf, 0x1163f, 0x1163f, 0x116b6, 0x116b6, 0x1172b, 0x1172b, 0x11839, 0x11839,
  0x1193d, 0x1193e, 0x119e0, 0x119e0, 0x11a34, 0x11a34, 0x11a47, 0x11a47, 0x11a99, 0x11a99, 0x11c3f,
  0x11c3f, 0x11d44, 0x11d45, 0x11d97, 0x11d97, 0x11f41, 0x11f42, 0x1612f, 0x1612f,
]);

// DerivedJoiningType tables for ContextJ ZWNJ rule (RFC 5892 Appendix A.1).
const JT_LEFT_OR_DUAL_RANGES = new Uint32Array([
  0x620, 0x620, 0x626, 0x626, 0x628, 0x628, 0x62a, 0x62e, 0x633, 0x63f, 0x641, 0x647, 0x649, 0x64a,
  0x66e, 0x66f, 0x678, 0x687, 0x69a, 0x6bf, 0x6c1, 0x6c2, 0x6cc, 0x6cc, 0x6ce, 0x6ce, 0x6d0, 0x6d1,
  0x6fa, 0x6fc, 0x6ff, 0x6ff, 0x712, 0x714, 0x71a, 0x71d, 0x71f, 0x727, 0x729, 0x729, 0x72b, 0x72b,
  0x72d, 0x72e, 0x74e, 0x758, 0x75c, 0x76a, 0x76d, 0x770, 0x772, 0x772, 0x775, 0x777, 0x77a, 0x77f,
  0x7ca, 0x7ea, 0x841, 0x845, 0x848, 0x848, 0x84a, 0x853, 0x855, 0x855, 0x860, 0x860, 0x862, 0x865,
  0x868, 0x868, 0x886, 0x886, 0x889, 0x88d, 0x88f, 0x88f, 0x8a0, 0x8a9, 0x8af, 0x8b0, 0x8b3, 0x8b8,
  0x8ba, 0x8c8, 0x1807, 0x1807, 0x1820, 0x1878, 0x1887, 0x18a8, 0x18aa, 0x18aa, 0xa840, 0xa872,
  0x10ac0, 0x10ac4, 0x10acd, 0x10acd, 0x10ad3, 0x10adc, 0x10ade, 0x10ae0, 0x10aeb, 0x10aee, 0x10b80,
  0x10b80, 0x10b82, 0x10b82, 0x10b86, 0x10b88, 0x10b8a, 0x10b8b, 0x10b8d, 0x10b8d, 0x10b90, 0x10b90,
  0x10bad, 0x10bae, 0x10d00, 0x10d21, 0x10d23, 0x10d23, 0x10ec3, 0x10ec4, 0x10ec6, 0x10ec7, 0x10f30,
  0x10f32, 0x10f34, 0x10f44, 0x10f51, 0x10f53, 0x10f70, 0x10f73, 0x10f76, 0x10f81, 0x10fb0, 0x10fb0,
  0x10fb2, 0x10fb3, 0x10fb8, 0x10fb8, 0x10fbb, 0x10fbc, 0x10fbe, 0x10fbf, 0x10fc1, 0x10fc1, 0x10fc4,
  0x10fc4, 0x10fca, 0x10fcb, 0x1e900, 0x1e943,
]);

const JT_RIGHT_OR_DUAL_RANGES = new Uint32Array([
  0x620, 0x620, 0x622, 0x63f, 0x641, 0x64a, 0x66e, 0x66f, 0x671, 0x673, 0x675, 0x6d3, 0x6d5, 0x6d5,
  0x6ee, 0x6ef, 0x6fa, 0x6fc, 0x6ff, 0x6ff, 0x710, 0x710, 0x712, 0x72f, 0x74d, 0x77f, 0x7ca, 0x7ea,
  0x840, 0x858, 0x860, 0x860, 0x862, 0x865, 0x867, 0x86a, 0x870, 0x882, 0x886, 0x886, 0x889, 0x88f,
  0x8a0, 0x8ac, 0x8ae, 0x8c8, 0x1807, 0x1807, 0x1820, 0x1878, 0x1887, 0x18a8, 0x18aa, 0x18aa,
  0xa840, 0xa871, 0x10ac0, 0x10ac5, 0x10ac7, 0x10ac7, 0x10ac9, 0x10aca, 0x10ace, 0x10ad6, 0x10ad8,
  0x10ae1, 0x10ae4, 0x10ae4, 0x10aeb, 0x10aef, 0x10b80, 0x10b91, 0x10ba9, 0x10bae, 0x10d01, 0x10d23,
  0x10ec2, 0x10ec4, 0x10ec6, 0x10ec7, 0x10f30, 0x10f44, 0x10f51, 0x10f54, 0x10f70, 0x10f81, 0x10fb0,
  0x10fb0, 0x10fb2, 0x10fb6, 0x10fb8, 0x10fbf, 0x10fc1, 0x10fc4, 0x10fc9, 0x10fca, 0x1e900, 0x1e943,
]);

const JT_T_REMOVE_RANGES = new Uint32Array([
  0x600, 0x605, 0x6dd, 0x6dd, 0x890, 0x891, 0x8e2, 0x8e2, 0x180e, 0x180e, 0x200c, 0x200d, 0x2066,
  0x2069, 0x110bd, 0x110bd, 0x110cd, 0x110cd,
]);

// RFC 5893 Bidi_Class bucket tables.
const BIDI_L = 0;
const BIDI_R_AL = 1;
const BIDI_AN = 2;
const BIDI_EN = 3;
const BIDI_NSM = 4;
const BIDI_NEUTRAL = 5; // ES | CS | ET | ON | BN
const BIDI_OTHER = 6; // B | S | WS | FSI | LRE | LRI | LRO | PDF | PDI | RLE | RLI | RLO

const BIDI_R_AL_RANGES = new Uint32Array([
  0x590, 0x590, 0x5be, 0x5be, 0x5c0, 0x5c0, 0x5c3, 0x5c3, 0x5c6, 0x5c6, 0x5c8, 0x5ff, 0x608, 0x608,
  0x60b, 0x60b, 0x60d, 0x60d, 0x61b, 0x64a, 0x66d, 0x66f, 0x671, 0x6d5, 0x6e5, 0x6e6, 0x6ee, 0x6ef,
  0x6fa, 0x710, 0x712, 0x72f, 0x74b, 0x7a5, 0x7b1, 0x7ea, 0x7f4, 0x7f5, 0x7fa, 0x7fc, 0x7fe, 0x815,
  0x81a, 0x81a, 0x824, 0x824, 0x828, 0x828, 0x82e, 0x858, 0x85c, 0x88f, 0x892, 0x896, 0x8a0, 0x8c9,
  0x200f, 0x200f, 0xfb1d, 0xfb1d, 0xfb1f, 0xfb28, 0xfb2a, 0xfbc2, 0xfbd3, 0xfd3d, 0xfd50, 0xfd8f,
  0xfd92, 0xfdc7, 0xfdf0, 0xfdfc, 0xfe70, 0xfefe, 0x10800, 0x1091e, 0x10920, 0x10a00, 0x10a04,
  0x10a04, 0x10a07, 0x10a0b, 0x10a10, 0x10a37, 0x10a3b, 0x10a3e, 0x10a40, 0x10ae4, 0x10ae7, 0x10b38,
  0x10b40, 0x10d23, 0x10d28, 0x10d2f, 0x10d3a, 0x10d3f, 0x10d4a, 0x10d68, 0x10d6f, 0x10e5f, 0x10e7f,
  0x10eaa, 0x10ead, 0x10ecf, 0x10ed9, 0x10ef9, 0x10f00, 0x10f45, 0x10f51, 0x10f81, 0x10f86, 0x10fff,
  0x1e800, 0x1e8cf, 0x1e8d7, 0x1e943, 0x1e94b, 0x1eeef, 0x1eef2, 0x1efff,
]);

const BIDI_AN_RANGES = new Uint32Array([
  0x600, 0x605, 0x660, 0x669, 0x66b, 0x66c, 0x6dd, 0x6dd, 0x890, 0x891, 0x8e2, 0x8e2, 0x10d30,
  0x10d39, 0x10d40, 0x10d49, 0x10e60, 0x10e7e,
]);

const BIDI_EN_RANGES = new Uint32Array([
  0x30, 0x39, 0xb2, 0xb3, 0xb9, 0xb9, 0x6f0, 0x6f9, 0x2070, 0x2070, 0x2074, 0x2079, 0x2080, 0x2089,
  0x2488, 0x249b, 0xff10, 0xff19, 0x102e1, 0x102fb, 0x1ccf0, 0x1ccf9, 0x1d7ce, 0x1d7ff, 0x1f100,
  0x1f10a, 0x1fbf0, 0x1fbf9,
]);

const BIDI_NEUTRAL_RANGES = new Uint32Array([
  0x0, 0x8, 0xe, 0x1b, 0x21, 0x2f, 0x3a, 0x40, 0x5b, 0x60, 0x7b, 0x84, 0x86, 0xa9, 0xab, 0xb1, 0xb4,
  0xb4, 0xb6, 0xb8, 0xbb, 0xbf, 0xd7, 0xd7, 0xf7, 0xf7, 0x2b9, 0x2ba, 0x2c2, 0x2cf, 0x2d2, 0x2df,
  0x2e5, 0x2ed, 0x2ef, 0x2ff, 0x374, 0x375, 0x37e, 0x37e, 0x384, 0x385, 0x387, 0x387, 0x3f6, 0x3f6,
  0x58a, 0x58a, 0x58d, 0x58f, 0x606, 0x607, 0x609, 0x60a, 0x60c, 0x60c, 0x60e, 0x60f, 0x66a, 0x66a,
  0x6de, 0x6de, 0x6e9, 0x6e9, 0x7f6, 0x7f9, 0x9f2, 0x9f3, 0x9fb, 0x9fb, 0xaf1, 0xaf1, 0xbf3, 0xbfa,
  0xc78, 0xc7e, 0xe3f, 0xe3f, 0xf3a, 0xf3d, 0x1390, 0x1399, 0x1400, 0x1400, 0x169b, 0x169c, 0x17db,
  0x17db, 0x17f0, 0x17f9, 0x1800, 0x180a, 0x180e, 0x180e, 0x1940, 0x1940, 0x1944, 0x1945, 0x19de,
  0x19ff, 0x1fbd, 0x1fbd, 0x1fbf, 0x1fc1, 0x1fcd, 0x1fcf, 0x1fdd, 0x1fdf, 0x1fed, 0x1fef, 0x1ffd,
  0x1ffe, 0x200b, 0x200d, 0x2010, 0x2027, 0x202f, 0x205e, 0x2060, 0x2065, 0x206a, 0x206f, 0x207a,
  0x207e, 0x208a, 0x208e, 0x20a0, 0x20cf, 0x2100, 0x2101, 0x2103, 0x2106, 0x2108, 0x2109, 0x2114,
  0x2114, 0x2116, 0x2118, 0x211e, 0x2123, 0x2125, 0x2125, 0x2127, 0x2127, 0x2129, 0x2129, 0x212e,
  0x212e, 0x213a, 0x213b, 0x2140, 0x2144, 0x214a, 0x214d, 0x2150, 0x215f, 0x2189, 0x218b, 0x2190,
  0x2335, 0x237b, 0x2394, 0x2396, 0x2429, 0x2440, 0x244a, 0x2460, 0x2487, 0x24ea, 0x26ab, 0x26ad,
  0x27ff, 0x2900, 0x2b73, 0x2b76, 0x2bff, 0x2ce5, 0x2cea, 0x2cf9, 0x2cff, 0x2e00, 0x2e5d, 0x2e80,
  0x2e99, 0x2e9b, 0x2ef3, 0x2f00, 0x2fd5, 0x2ff0, 0x2fff, 0x3001, 0x3004, 0x3008, 0x3020, 0x3030,
  0x3030, 0x3036, 0x3037, 0x303d, 0x303f, 0x309b, 0x309c, 0x30a0, 0x30a0, 0x30fb, 0x30fb, 0x31c0,
  0x31e5, 0x31ef, 0x31ef, 0x321d, 0x321e, 0x3250, 0x325f, 0x327c, 0x327e, 0x32b1, 0x32bf, 0x32cc,
  0x32cf, 0x3377, 0x337a, 0x33de, 0x33df, 0x33ff, 0x33ff, 0x4dc0, 0x4dff, 0xa490, 0xa4c6, 0xa60d,
  0xa60f, 0xa673, 0xa673, 0xa67e, 0xa67f, 0xa700, 0xa721, 0xa788, 0xa788, 0xa828, 0xa82b, 0xa838,
  0xa839, 0xa874, 0xa877, 0xab6a, 0xab6b, 0xfb29, 0xfb29, 0xfbc3, 0xfbd2, 0xfd3e, 0xfd4f, 0xfd90,
  0xfd91, 0xfdc8, 0xfdef, 0xfdfd, 0xfdff, 0xfe10, 0xfe19, 0xfe30, 0xfe52, 0xfe54, 0xfe66, 0xfe68,
  0xfe6b, 0xfeff, 0xfeff, 0xff01, 0xff0f, 0xff1a, 0xff20, 0xff3b, 0xff40, 0xff5b, 0xff65, 0xffe0,
  0xffe6, 0xffe8, 0xffee, 0xfff0, 0xffff, 0x10101, 0x10101, 0x10140, 0x1018c, 0x10190, 0x1019c,
  0x101a0, 0x101a0, 0x1091f, 0x1091f, 0x10b39, 0x10b3f, 0x10d6e, 0x10d6e, 0x10ed0, 0x10ed8, 0x11052,
  0x11065, 0x11660, 0x1166c, 0x11fd5, 0x11ff1, 0x16fe2, 0x16fe2, 0x1bca0, 0x1bca3, 0x1cc00, 0x1ccd5,
  0x1ccfa, 0x1ccfc, 0x1cd00, 0x1ceb3, 0x1ceba, 0x1ced0, 0x1cee0, 0x1cef0, 0x1d173, 0x1d17a, 0x1d1e9,
  0x1d1ea, 0x1d200, 0x1d241, 0x1d245, 0x1d245, 0x1d300, 0x1d356, 0x1d6c1, 0x1d6c1, 0x1d6db, 0x1d6db,
  0x1d6fb, 0x1d6fb, 0x1d715, 0x1d715, 0x1d735, 0x1d735, 0x1d74f, 0x1d74f, 0x1d76f, 0x1d76f, 0x1d789,
  0x1d789, 0x1d7a9, 0x1d7a9, 0x1d7c3, 0x1d7c3, 0x1e2ff, 0x1e2ff, 0x1eef0, 0x1eef1, 0x1f000, 0x1f02b,
  0x1f030, 0x1f093, 0x1f0a0, 0x1f0ae, 0x1f0b1, 0x1f0bf, 0x1f0c1, 0x1f0cf, 0x1f0d1, 0x1f0f5, 0x1f10b,
  0x1f10f, 0x1f12f, 0x1f12f, 0x1f16a, 0x1f16f, 0x1f1ad, 0x1f1ad, 0x1f260, 0x1f265, 0x1f300, 0x1f6d8,
  0x1f6dc, 0x1f6ec, 0x1f6f0, 0x1f6fc, 0x1f700, 0x1f7d9, 0x1f7e0, 0x1f7eb, 0x1f7f0, 0x1f7f0, 0x1f800,
  0x1f80b, 0x1f810, 0x1f847, 0x1f850, 0x1f859, 0x1f860, 0x1f887, 0x1f890, 0x1f8ad, 0x1f8b0, 0x1f8bb,
  0x1f8c0, 0x1f8c1, 0x1f8d0, 0x1f8d8, 0x1f900, 0x1fa57, 0x1fa60, 0x1fa6d, 0x1fa70, 0x1fa7c, 0x1fa80,
  0x1fa8a, 0x1fa8e, 0x1fac6, 0x1fac8, 0x1fac8, 0x1facd, 0x1fadc, 0x1fadf, 0x1faea, 0x1faef, 0x1faf8,
  0x1fb00, 0x1fb92, 0x1fb94, 0x1fbef, 0x1fbfa, 0x1fbfa, 0x1fffe, 0x1ffff, 0x2fffe, 0x2ffff, 0x3fffe,
  0x3ffff, 0x4fffe, 0x4ffff, 0x5fffe, 0x5ffff, 0x6fffe, 0x6ffff, 0x7fffe, 0x7ffff, 0x8fffe, 0x8ffff,
  0x9fffe, 0x9ffff, 0xafffe, 0xaffff, 0xbfffe, 0xbffff, 0xcfffe, 0xcffff, 0xdfffe, 0xe00ff, 0xe01f0,
  0xe0fff, 0xefffe, 0xeffff, 0xffffe, 0xfffff, 0x10fffe, 0x10ffff,
]);

const BIDI_OTHER_RANGES = new Uint32Array([
  0x9, 0xd, 0x1c, 0x20, 0x85, 0x85, 0x1680, 0x1680, 0x2000, 0x200a, 0x2028, 0x202e, 0x205f, 0x205f,
  0x2066, 0x2069, 0x3000, 0x3000,
]);

// Binary search over sorted inclusive [start, end] range pairs.
function inRanges(ranges: Uint32Array, cp: number): boolean {
  let lo = 0;
  let hi = (ranges.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = ranges[mid << 1]!;
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > ranges[(mid << 1) + 1]!) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isStd3AsciiChar(cp: number): boolean {
  return (cp >= 0x61 && cp <= 0x7a) || (cp >= 0x30 && cp <= 0x39) || cp === 0x2d;
}

function isStd3AsciiOrDot(cp: number): boolean {
  return isStd3AsciiChar(cp) || cp === 0x2e;
}

const STATUS_VALID = 0;
const STATUS_MAPPED = 1;
const STATUS_DISALLOWED = 2;
const STATUS_IGNORED = 3;
const STATUS_DEVIATION = 4;

interface CodePointMapping {
  status: number;
  mapped: string;
}

const _cpCache = new Map<number, CodePointMapping>();

function lookupNonAscii(cp: number, ch: string): CodePointMapping {
  const cached = _cpCache.get(cp);
  if (cached !== undefined) return cached;

  let entry: CodePointMapping;
  if (cp === 0x00df || cp === 0x03c2 || cp === 0x200c || cp === 0x200d) {
    entry = { status: STATUS_DEVIATION, mapped: ch };
  } else if (inRanges(UTS46_IGNORED_RANGES, cp)) {
    entry = { status: STATUS_IGNORED, mapped: '' };
  } else if (
    (cp >= 0xd800 && cp <= 0xdfff) ||
    inRanges(UTS46_DISALLOWED_RANGES, cp) ||
    RE_UNASSIGNED_OR_PRIVATE.test(ch)
  ) {
    entry = { status: STATUS_DISALLOWED, mapped: ch };
  } else if (cp >= 0x13a0 && cp <= 0x13f5) {
    // Cherokee uppercase range is UTS #46 valid without lowercasing.
    entry = { status: STATUS_VALID, mapped: ch };
  } else if (cp >= 0x13f8 && cp <= 0x13fd) {
    entry = { status: STATUS_MAPPED, mapped: String.fromCharCode(cp - 8) };
  } else if (cp >= 0xab70 && cp <= 0xabbf) {
    entry = { status: STATUS_MAPPED, mapped: String.fromCharCode(cp - 0xab70 + 0x13a0) };
  } else {
    const exc = UTS46_MAPPED_EXCEPTIONS.get(cp);
    if (exc !== undefined) {
      entry = { status: STATUS_MAPPED, mapped: exc };
    } else {
      const folded = ch.normalize('NFKC').toLowerCase().normalize('NFC');
      entry =
        folded === ch
          ? { status: STATUS_VALID, mapped: ch }
          : { status: STATUS_MAPPED, mapped: folded };
    }
  }

  // Keep cache bounded in long-lived realms.
  if (_cpCache.size < 4096) _cpCache.set(cp, entry);
  return entry;
}

function isTransparentJoining(cp: number, ch: string): boolean {
  if (cp === 0x1e94b) return true;
  if (inRanges(JT_T_REMOVE_RANGES, cp)) return false;
  return RE_MN_ME_CF.test(ch);
}

function getBidiClass(cp: number, ch: string): number {
  if (cp < 0x80) {
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return BIDI_L;
    if (cp >= 0x30 && cp <= 0x39) return BIDI_EN;
    if (cp === 0x20 || (cp >= 0x09 && cp <= 0x0d) || (cp >= 0x1c && cp <= 0x1f)) return BIDI_OTHER;
    return BIDI_NEUTRAL;
  }
  if (inRanges(BIDI_R_AL_RANGES, cp)) return BIDI_R_AL;
  if (inRanges(BIDI_AN_RANGES, cp)) return BIDI_AN;
  if (inRanges(BIDI_EN_RANGES, cp)) return BIDI_EN;
  if (
    cp !== 0x0cbf &&
    cp !== 0x0cc6 &&
    cp !== 0x11a07 &&
    cp !== 0x11a08 &&
    cp !== 0x11c3f &&
    RE_MN_ME.test(ch)
  ) {
    return BIDI_NSM;
  }
  if (inRanges(BIDI_NEUTRAL_RANGES, cp)) return BIDI_NEUTRAL;
  if (inRanges(BIDI_OTHER_RANGES, cp)) return BIDI_OTHER;
  return BIDI_L;
}

function toCodePoints(str: string): number[] {
  const cps: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const cp = str.codePointAt(i)!;
    cps.push(cp);
    if (cp > 0xffff) i++;
  }
  return cps;
}

// ---------------------------------------------------------------------------
// RFC 3492 Punycode
// ---------------------------------------------------------------------------

function adaptBias(delta: number, numPoints: number, firstTime: boolean): number {
  let d = firstTime ? Math.floor(delta / DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  const maxDelta = ((BASE - TMIN) * TMAX) >> 1;
  while (d > maxDelta) {
    d = Math.floor(d / (BASE - TMIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - TMIN + 1) * d) / (d + SKEW));
}

function encodeDigit(digit: number): string {
  // 0..25 -> 'a'..'z' (97..122); 26..35 -> '0'..'9' (48..57)
  return String.fromCharCode(digit + 22 + 75 * (digit < 26 ? 1 : 0));
}

function decodeDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 26; // '0'..'9'
  if (code >= 0x41 && code <= 0x5a) return code - 0x41; // 'A'..'Z'
  if (code >= 0x61 && code <= 0x7a) return code - 0x61; // 'a'..'z'
  throw new RangeError('Invalid Punycode input');
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 127) return false;
  }
  return true;
}

function codePointsToString(points: readonly number[]): string {
  const chunkSize = 4096;
  if (points.length <= chunkSize) return String.fromCodePoint(...points);
  let out = '';
  for (let i = 0; i < points.length; i += chunkSize) {
    out += String.fromCodePoint(...points.slice(i, i + chunkSize));
  }
  return out;
}

/**
 * Encode a Unicode string into its raw RFC 3492 Punycode representation
 * (without the `xn--` ACE prefix).
 *
 * Throws `RangeError` if the encoded delta overflows 32-bit signed integers.
 *
 * @internal
 */
export function punycodeEncode(input: string): string {
  const points = toCodePoints(input);

  let output = '';
  let handled = 0;
  for (const cp of points) {
    if (cp < INITIAL_N) {
      output += String.fromCharCode(cp);
      handled++;
    }
  }

  const basic = handled;
  if (basic > 0) output += DELIMITER;

  let n = INITIAL_N;
  let delta = 0;
  let bias = INITIAL_BIAS;

  while (handled < points.length) {
    let m = MAX_INT;
    for (const cp of points) {
      if (cp >= n && cp < m) m = cp;
    }

    const handledPlusOne = handled + 1;
    if (m - n > Math.floor((MAX_INT - delta) / handledPlusOne)) {
      throw new RangeError('Punycode overflow');
    }
    delta += (m - n) * handledPlusOne;
    n = m;

    for (const cp of points) {
      if (cp < n) {
        if (++delta > MAX_INT) throw new RangeError('Punycode overflow');
        continue;
      }
      if (cp !== n) continue;

      let q = delta;
      for (let k = BASE; ; k += BASE) {
        const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
        if (q < t) break;
        const baseMinusT = BASE - t;
        output += encodeDigit(t + ((q - t) % baseMinusT));
        q = Math.floor((q - t) / baseMinusT);
      }
      output += encodeDigit(q);
      bias = adaptBias(delta, handled + 1, handled === basic);
      delta = 0;
      handled++;
    }

    delta++;
    n++;
  }

  return output;
}

/**
 * Decode a raw RFC 3492 Punycode string (without the `xn--` ACE prefix) back
 * to Unicode.
 *
 * Rejects non-ASCII characters, invalid digits, truncated delta encodings,
 * integer overflow, and out-of-range or surrogate code points with `RangeError`.
 *
 * @internal
 */
export function punycodeDecode(input: string): string {
  const output: number[] = [];
  const lastDelim = input.lastIndexOf(DELIMITER);
  const basicEnd = lastDelim < 0 ? 0 : lastDelim;

  for (let j = 0; j < basicEnd; j++) {
    const code = input.charCodeAt(j);
    if (code >= INITIAL_N) throw new RangeError('Invalid Punycode input');
    output.push(code);
  }

  let n = INITIAL_N;
  let i = 0;
  let bias = INITIAL_BIAS;
  let index = basicEnd > 0 ? basicEnd + 1 : 0;

  while (index < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (index >= input.length) throw new RangeError('Invalid Punycode input');
      const digit = decodeDigit(input.charCodeAt(index++));
      if (digit > Math.floor((MAX_INT - i) / w)) {
        throw new RangeError('Punycode overflow');
      }
      i += digit * w;
      const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
      if (digit < t) break;
      const baseMinusT = BASE - t;
      if (w > Math.floor(MAX_INT / baseMinusT)) {
        throw new RangeError('Punycode overflow');
      }
      w *= baseMinusT;
    }

    const out = output.length + 1;
    bias = adaptBias(i - oldi, out, oldi === 0);
    const deltaN = Math.floor(i / out);
    if (deltaN > MAX_INT - n) throw new RangeError('Punycode overflow');
    n += deltaN;
    if (n > MAX_CODE_POINT || (n >= 0xd800 && n <= 0xdfff)) {
      throw new RangeError('Invalid Punycode code point');
    }
    i %= out;
    output.splice(i++, 0, n);
  }

  return codePointsToString(output);
}

// ---------------------------------------------------------------------------
// UTS #46 Validation Helpers
// ---------------------------------------------------------------------------

function checkContextJ(cps: readonly number[]): boolean {
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i]!;
    if (cp !== 0x200c && cp !== 0x200d) continue;

    // Rule 1 (both ZWNJ & ZWJ): Preceded by a Virama (CCC == 9).
    if (i > 0 && inRanges(VIRAMA_RANGES, cps[i - 1]!)) continue;

    // ZWJ only has the Virama rule.
    if (cp === 0x200d) return false;

    // ZWNJ Rule 2: (L|D) T* ZWNJ T* (R|D)
    let leftOk = false;
    for (let j = i - 1; j >= 0; j--) {
      const prev = cps[j]!;
      if (inRanges(JT_LEFT_OR_DUAL_RANGES, prev)) {
        leftOk = true;
        break;
      }
      if (!isTransparentJoining(prev, String.fromCodePoint(prev))) break;
    }
    if (!leftOk) return false;

    let rightOk = false;
    for (let j = i + 1; j < cps.length; j++) {
      const next = cps[j]!;
      if (inRanges(JT_RIGHT_OR_DUAL_RANGES, next)) {
        rightOk = true;
        break;
      }
      if (!isTransparentJoining(next, String.fromCodePoint(next))) break;
    }
    if (!rightOk) return false;
  }
  return true;
}

function isBidiDomain(labels: readonly string[]): boolean {
  for (const label of labels) {
    for (let i = 0; i < label.length; i++) {
      const cp = label.codePointAt(i)!;
      if (cp > 0xffff) i++;
      if (cp < 0x0590) continue;
      if (cp >= 0x0900 && cp <= 0xfb1c && cp !== 0x200f) continue;
      if (cp >= 0x1f000 && cp <= 0x3ffff) continue;
      if (inRanges(BIDI_R_AL_RANGES, cp) || inRanges(BIDI_AN_RANGES, cp)) return true;
    }
  }
  return false;
}

function checkBidiLabel(label: string): boolean {
  if (label.length === 0) return true;
  const cps = toCodePoints(label);
  const firstCp = cps[0]!;
  const firstClass = getBidiClass(firstCp, String.fromCodePoint(firstCp));

  // RFC 5893 Rule 1: First character must be L, R, or AL.
  if (firstClass !== BIDI_L && firstClass !== BIDI_R_AL) return false;

  // Find last non-NSM character.
  let lastNonNsmIdx = cps.length - 1;
  while (lastNonNsmIdx >= 0) {
    const cp = cps[lastNonNsmIdx]!;
    if (getBidiClass(cp, String.fromCodePoint(cp)) !== BIDI_NSM) break;
    lastNonNsmIdx--;
  }
  if (lastNonNsmIdx < 0) return false;

  const lastCp = cps[lastNonNsmIdx]!;
  const lastClass = getBidiClass(lastCp, String.fromCodePoint(lastCp));

  if (firstClass === BIDI_R_AL) {
    // RTL label:
    // Rule 3: End of RTL label (ignoring trailing NSM) must be R, AL, EN, or AN.
    if (lastClass !== BIDI_R_AL && lastClass !== BIDI_EN && lastClass !== BIDI_AN) {
      return false;
    }
    // Rules 2 & 4: Only R, AL, AN, EN, ES, CS, ET, ON, BN, NSM allowed; EN and AN cannot mix.
    let hasEN = false;
    let hasAN = false;
    for (let i = 0; i < cps.length; i++) {
      const cp = cps[i]!;
      const cls = getBidiClass(cp, String.fromCodePoint(cp));
      if (cls === BIDI_L || cls === BIDI_OTHER) return false;
      if (cls === BIDI_EN) hasEN = true;
      else if (cls === BIDI_AN) hasAN = true;
    }
    if (hasEN && hasAN) return false;
  } else {
    // LTR label:
    // Rule 6: End of LTR label (ignoring trailing NSM) must be L or EN.
    if (lastClass !== BIDI_L && lastClass !== BIDI_EN) return false;
    // Rule 5: Only L, EN, ES, CS, ET, ON, BN, NSM allowed.
    for (let i = 0; i < cps.length; i++) {
      const cp = cps[i]!;
      const cls = getBidiClass(cp, String.fromCodePoint(cp));
      if (cls === BIDI_R_AL || cls === BIDI_AN || cls === BIDI_OTHER) return false;
    }
  }
  return true;
}

function validateLabel(
  label: string,
  fromPunycode: boolean,
  checkHyphens: boolean,
  checkJoiners: boolean,
  useSTD3: boolean,
): boolean {
  if (label.length === 0) return true;

  // V1: Label must be in NFC.
  if (label !== label.normalize('NFC')) return false;

  // V2 & V3: Hyphen restrictions when CheckHyphens is enabled.
  if (checkHyphens) {
    if (label.charCodeAt(0) === 0x2d || label.charCodeAt(label.length - 1) === 0x2d) {
      return false;
    }
    if (label.length >= 4 && label.charCodeAt(2) === 0x2d && label.charCodeAt(3) === 0x2d) {
      return false;
    }
  } else if (fromPunycode) {
    // V4: If not CheckHyphens, a decoded Punycode label must not start with "xn--".
    if (label.startsWith(ACE_PREFIX)) return false;
  }

  // V5: Label must not contain U+002E ('.').
  if (fromPunycode && label.includes('.')) return false;

  // V6: Label must not begin with a combining mark.
  if (RE_MARK.test(label)) return false;

  let hasJoiner = false;
  let cpCount = 0;

  for (let i = 0; i < label.length; i++) {
    const cp = label.codePointAt(i)!;
    const ch = cp > 0xffff ? label.slice(i, i + 2) : label[i]!;
    if (cp > 0xffff) i++;
    cpCount++;

    if (cp === 0x200c || cp === 0x200d) hasJoiner = true;

    if (fromPunycode) {
      // V7: Every code point in a decoded label must have status valid or deviation
      // (not mapped, ignored, or disallowed).
      if (cp < 0x80) {
        if (cp >= 0x41 && cp <= 0x5a) return false;
        if (useSTD3 && !isStd3AsciiChar(cp)) return false;
      } else {
        const entry = lookupNonAscii(cp, ch);
        if (entry.status !== STATUS_VALID && entry.status !== STATUS_DEVIATION) {
          return false;
        }
      }
    } else if (useSTD3 && cp < 0x80 && !isStd3AsciiChar(cp)) {
      return false;
    }
  }

  if (cpCount > PUNYCODE_ENCODE_MAX_INPUT_LENGTH && !isAscii(label)) return false;

  // V8: ContextJ rules for ZWNJ/ZWJ.
  if (checkJoiners && hasJoiner) {
    if (!checkContextJ(toCodePoints(label))) return false;
  }

  return true;
}

interface ResolvedUts46Options {
  lowercaseAscii: boolean;
  checkHyphens: boolean;
  checkBidi: boolean;
  checkJoiners: boolean;
  useSTD3: boolean;
  verifyDnsLength: boolean;
}

function resolveOptions(options?: IdnaEncodeOptions): ResolvedUts46Options {
  const strict = options?.beStrict === true;
  return {
    lowercaseAscii: options?.lowercaseAscii ?? strict,
    checkHyphens: options?.checkHyphens ?? strict,
    checkBidi: options?.checkBidi ?? true,
    checkJoiners: options?.checkJoiners ?? true,
    useSTD3: options?.useSTD3ASCIIRules ?? strict,
    verifyDnsLength: options?.verifyDnsLength ?? strict,
  };
}

function verifyDnsLength(asciiLabels: readonly string[]): boolean {
  let totalLen = 0;
  for (let i = 0; i < asciiLabels.length; i++) {
    const label = asciiLabels[i]!;
    const isTrailingEmpty = i === asciiLabels.length - 1 && i > 0 && label.length === 0;
    if (!isTrailingEmpty) {
      if (label.length < 1 || label.length > 63) return false;
      totalLen += label.length + (i > 0 ? 1 : 0);
    }
  }
  return totalLen >= 1 && totalLen <= 253;
}

function uts46Process(
  domain: string,
  opts: ResolvedUts46Options,
): {
  labels: string[];
  valid: boolean;
} {
  let valid = true;

  // Step 1: Map each code point per UTS #46 IdnaMappingTable (Transitional_Processing = false).
  let mapped = '';
  for (let i = 0; i < domain.length; i++) {
    const cp = domain.codePointAt(i)!;
    if (cp < 0x80) {
      if (cp >= 0x41 && cp <= 0x5a) {
        mapped += String.fromCharCode(cp + 32);
      } else {
        if (opts.useSTD3 && !isStd3AsciiOrDot(cp)) valid = false;
        mapped += domain[i]!;
      }
      continue;
    }
    const ch = cp > 0xffff ? domain.slice(i, i + 2) : domain[i]!;
    if (cp > 0xffff) i++;

    const entry = lookupNonAscii(cp, ch);
    if (entry.status === STATUS_DISALLOWED) {
      valid = false;
      mapped += ch;
    } else if (entry.status === STATUS_IGNORED) {
      // Omit ignored code point.
    } else if (entry.status === STATUS_MAPPED) {
      if (opts.useSTD3) {
        for (let k = 0; k < entry.mapped.length; k++) {
          const mc = entry.mapped.charCodeAt(k);
          if (mc < 0x80 && !isStd3AsciiOrDot(mc)) {
            valid = false;
            break;
          }
        }
      }
      mapped += entry.mapped;
    } else {
      // STATUS_VALID or STATUS_DEVIATION (kept verbatim with Transitional_Processing = false)
      mapped += ch;
    }
  }

  // Step 2: Normalize to NFC.
  const normalized = mapped.normalize('NFC');

  // Step 3: Split into labels at U+002E ('.').
  const rawLabels = normalized.split('.');
  const labels: string[] = new Array(rawLabels.length);

  // Step 4: Convert/Validate each label.
  for (let i = 0; i < rawLabels.length; i++) {
    const label = rawLabels[i]!;
    if (label.startsWith(ACE_PREFIX)) {
      if (!isAscii(label)) {
        valid = false;
        labels[i] = label;
        continue;
      }
      const payload = label.slice(ACE_PREFIX.length);
      if (
        payload.length === 0 ||
        payload.endsWith(DELIMITER) ||
        payload.length > PUNYCODE_DECODE_MAX_INPUT_LENGTH
      ) {
        valid = false;
        labels[i] = label;
        continue;
      }
      let decoded: string;
      try {
        decoded = punycodeDecode(payload);
      } catch (_e) {
        valid = false;
        labels[i] = label;
        continue;
      }
      if (decoded.length === 0 || isAscii(decoded)) {
        valid = false;
        labels[i] = label;
        continue;
      }
      if (!validateLabel(decoded, true, opts.checkHyphens, opts.checkJoiners, opts.useSTD3)) {
        valid = false;
      }
      labels[i] = decoded;
    } else {
      if (!validateLabel(label, false, opts.checkHyphens, opts.checkJoiners, opts.useSTD3)) {
        valid = false;
      }
      labels[i] = label;
    }
  }

  // Step 4b: RFC 5893 Bidi check across the domain when any label has RTL characters.
  if (opts.checkBidi && isBidiDomain(labels)) {
    for (let i = 0; i < labels.length; i++) {
      if (!checkBidiLabel(labels[i]!)) {
        valid = false;
        break;
      }
    }
  }

  return { labels, valid };
}

// Fast-path check for purely ASCII domains without `xn--` labels.
function tryAsciiFastPath(domain: string, opts: ResolvedUts46Options): string | null | undefined {
  let hasUpper = false;
  let labelStart = 0;
  let labelCount = 1;
  let totalLenNoTrailingDot = 0;

  for (let i = 0; i <= domain.length; i++) {
    const isEnd = i === domain.length;
    const code = isEnd ? 0x2e : domain.charCodeAt(i);
    if (code > 0x7f) return undefined; // Non-ASCII -> full UTS #46 path.

    if (code === 0x2e) {
      const labelLen = i - labelStart;
      // Check for case-insensitive "xn--" prefix -> must decode and reverify.
      if (
        labelLen >= 4 &&
        (domain.charCodeAt(labelStart) | 32) === 0x78 &&
        (domain.charCodeAt(labelStart + 1) | 32) === 0x6e &&
        domain.charCodeAt(labelStart + 2) === 0x2d &&
        domain.charCodeAt(labelStart + 3) === 0x2d
      ) {
        return undefined;
      }
      if (opts.checkHyphens && labelLen > 0) {
        if (
          domain.charCodeAt(labelStart) === 0x2d ||
          domain.charCodeAt(i - 1) === 0x2d ||
          (labelLen >= 4 &&
            domain.charCodeAt(labelStart + 2) === 0x2d &&
            domain.charCodeAt(labelStart + 3) === 0x2d)
        ) {
          return null;
        }
      }
      if (opts.verifyDnsLength) {
        const isTrailingEmpty = isEnd && labelCount > 1 && labelLen === 0;
        if (!isTrailingEmpty) {
          if (labelLen < 1 || labelLen > 63) return null;
          totalLenNoTrailingDot += labelLen + (labelCount > 1 ? 1 : 0);
        }
      }
      if (!isEnd) {
        labelStart = i + 1;
        labelCount++;
      }
    } else if (code >= 0x41 && code <= 0x5a) {
      hasUpper = true;
    } else if (opts.useSTD3 && !isStd3AsciiChar(code)) {
      return null;
    }
  }

  if (opts.verifyDnsLength && (totalLenNoTrailingDot < 1 || totalLenNoTrailingDot > 253)) {
    return null;
  }

  if (hasUpper && opts.lowercaseAscii) return domain.toLowerCase();
  return domain;
}

/**
 * Encode one domain label to its ASCII / ACE (`xn--...`) form.
 *
 * Purely ASCII labels take a fast path (lowercased only when
 * `options.lowercaseAscii` is `true`). Non-ASCII labels are processed through
 * UTS #46 mapping/normalization and Punycode-encoded with the `xn--` prefix.
 *
 * @internal
 */
export function encodeIdnaLabel(label: string, options?: IdnaEncodeOptions): string {
  if (isAscii(label)) return options?.lowercaseAscii ? label.toLowerCase() : label;
  const ascii = domainToAscii(label, { ...options, lowercaseAscii: true });
  return ascii;
}

/**
 * Decode one ACE (`xn--...`) domain label to Unicode, leaving non-ACE labels
 * unchanged.
 *
 * @internal
 */
export function decodeIdnaLabel(label: string): string {
  if (
    label.length >= ACE_PREFIX.length &&
    label.slice(0, ACE_PREFIX.length).toLowerCase() === ACE_PREFIX
  ) {
    return punycodeDecode(label.slice(ACE_PREFIX.length).toLowerCase());
  }
  return label;
}

/**
 * Non-throwing UTS #46 `ToASCII` implementation per WHATWG URL §3.3.
 *
 * Returns `null` when UTS #46 processing or DNS length verification fails.
 *
 * @internal
 */
export function tryDomainToAscii(domain: string, options?: IdnaEncodeOptions): string | null {
  const opts = resolveOptions(options);
  const fast = tryAsciiFastPath(domain, opts);
  if (fast !== undefined) return fast;

  const { labels, valid } = uts46Process(domain, opts);
  if (!valid) return null;

  const asciiLabels: string[] = new Array(labels.length);
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i]!;
    if (isAscii(label)) {
      asciiLabels[i] = label;
    } else {
      try {
        asciiLabels[i] = ACE_PREFIX + punycodeEncode(label);
      } catch (_e) {
        return null;
      }
    }
  }

  if (opts.verifyDnsLength && !verifyDnsLength(asciiLabels)) {
    return null;
  }

  return asciiLabels.join('.');
}

/**
 * Convert a domain name to ASCII / Punycode ACE form using Unicode UTS #46.
 *
 * Throws `RangeError` if the domain fails UTS #46 validation. Purely ASCII
 * domains without `xn--` labels preserve case unless `options.lowercaseAscii`
 * or `options.beStrict` is `true`.
 *
 * @internal
 */
export function domainToAscii(domain: string, options?: IdnaEncodeOptions): string {
  const result = tryDomainToAscii(domain, options);
  if (result === null) {
    throw new RangeError(`Invalid IDNA domain: ${domain}`);
  }
  return result;
}

/**
 * Convert a domain name to Unicode form using Unicode UTS #46 `ToUnicode`,
 * returning both the processed domain and whether validation succeeded.
 *
 * @internal
 */
export function tryDomainToUnicode(domain: string, options?: IdnaEncodeOptions): IdnaUnicodeResult {
  const opts = resolveOptions({ ...options, lowercaseAscii: options?.lowercaseAscii ?? true });
  const fast = tryAsciiFastPath(domain, opts);
  if (fast !== undefined) {
    return { domain: fast ?? domain, valid: fast !== null };
  }
  const { labels, valid } = uts46Process(domain, opts);
  return { domain: labels.join('.'), valid };
}

/**
 * Convert a domain name to Unicode form using Unicode UTS #46 `ToUnicode`.
 *
 * @internal
 */
export function domainToUnicode(domain: string, options?: IdnaEncodeOptions): string {
  return tryDomainToUnicode(domain, options).domain;
}
