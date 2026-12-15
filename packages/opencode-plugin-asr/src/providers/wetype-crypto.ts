import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

// SEC 2 secp128r1 curve parameters
const P = 0xfffffffdffffffffffffffffffffffffn;
const A = 0xfffffffdfffffffffffffffffffffffcn;
const GX = 0x161ff7528b899b2d0c28607ca52c5b86n;
const GY = 0xcf5ac8395bafeb13c02da292dded7a83n;
const P_MINUS_2 = P - 2n;

export interface EcPoint {
  readonly x: bigint;
  readonly y: bigint;
}

const GENERATOR: EcPoint = { x: GX, y: GY };

function mod(value: bigint): bigint {
  const r = value % P;
  return r >= 0n ? r : r + P;
}

function modPow(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = mod(result * b);
    b = mod(b * b);
    e >>= 1n;
  }
  return result;
}

function modInv(value: bigint): bigint {
  return modPow(value, P_MINUS_2);
}

export function hex32(value: bigint): string {
  return value.toString(16).toUpperCase().padStart(32, '0');
}

export function pointAdd(p1: EcPoint | null, p2: EcPoint | null): EcPoint | null {
  if (!p1) return p2;
  if (!p2) return p1;
  if (p1.x === p2.x && mod(p1.y + p2.y) === 0n) return null;

  let lambda: bigint;
  if (p1.x === p2.x && p1.y === p2.y) {
    const num = mod(3n * p1.x * p1.x + A);
    const den = modInv(mod(2n * p1.y));
    lambda = mod(num * den);
  } else {
    const num = mod(p2.y - p1.y);
    const den = modInv(mod(p2.x - p1.x));
    lambda = mod(num * den);
  }

  const x3 = mod(lambda * lambda - p1.x - p2.x);
  const y3 = mod(lambda * (p1.x - x3) - p1.y);
  return { x: x3, y: y3 };
}

export function scalarMul(k: bigint, point: EcPoint = GENERATOR): EcPoint | null {
  let result: EcPoint | null = null;
  let cur: EcPoint | null = point;
  let scalar = k;
  while (scalar > 0n) {
    if ((scalar & 1n) === 1n) result = pointAdd(result, cur);
    cur = pointAdd(cur, cur);
    scalar >>= 1n;
  }
  return result;
}

export function generateSecp128r1KeyPair(): { privateKey: bigint; publicKeyHex: string } {
  const bytes = randomBytes(16);
  const raw = BigInt(`0x${bytes.toString('hex')}`);
  const privateKey = (raw % (P - 2n)) + 1n;
  const pub = scalarMul(privateKey);
  if (!pub) throw new Error('Failed to generate secp128r1 keypair');
  return {
    privateKey,
    publicKeyHex: `04${hex32(pub.x)}${hex32(pub.y)}`,
  };
}

export function deriveSecp128r1AesKey(
  privateKey: bigint,
  serverPublicKeyHex: string,
): string | null {
  if (serverPublicKeyHex.length !== 66 || !serverPublicKeyHex.startsWith('04')) return null;
  const sxHex = serverPublicKeyHex.slice(2, 34);
  const syHex = serverPublicKeyHex.slice(34, 66);
  if (!/^[0-9a-fA-F]{32}$/.test(sxHex) || !/^[0-9a-fA-F]{32}$/.test(syHex)) return null;
  const shared = scalarMul(privateKey, {
    x: BigInt(`0x${sxHex}`),
    y: BigInt(`0x${syHex}`),
  });
  return shared ? hex32(shared.x) : null;
}

export const WETYPE_SIGN_KEY = 'zN7rB3bL4pO8jW1o';
export const WETYPE_HANDSHAKE_AES_KEY = 'D4Y5U3Y2M0C0T7N4P1P7O2N6E1I2Y1U6';

export function md5Upper(data: Uint8Array): string {
  return createHash('md5').update(data).digest('hex').toUpperCase();
}

export function sha256Upper(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase();
}

export function randomLowercase(count: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const bytes = randomBytes(count);
  let out = '';
  for (let i = 0; i < count; i += 1) {
    out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  }
  return out;
}

export function randomDigits(count: number): string {
  const bytes = randomBytes(count);
  let out = '';
  for (let i = 0; i < count; i += 1) {
    out += String((bytes[i] ?? 0) % 10);
  }
  return out;
}

export function generateWeTypeDeviceCode(deviceName: string): string {
  const padCount = Math.max(0, 17 - deviceName.length);
  const padded = '0'.repeat(padCount) + deviceName;
  const prefix32 = `MAC${padded.slice(0, 17)}${randomLowercase(12)}`;
  const md5 = md5Upper(Buffer.from(prefix32 + WETYPE_SIGN_KEY, 'utf8'));
  return prefix32 + md5;
}

export function aes256EcbEncrypt(keyAscii: string, data: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-ecb', Buffer.from(keyAscii, 'utf8'), null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function aes256EcbDecrypt(keyAscii: string, data: Uint8Array): Buffer {
  if (data.length === 0) return Buffer.alloc(0);
  const decipher = createDecipheriv('aes-256-ecb', Buffer.from(keyAscii, 'utf8'), null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function encodeVarint(value: number | bigint): Buffer {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

export function pbEncodeUInt(field: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

export function pbEncodeBytes(field: number, value: Uint8Array): Buffer {
  return Buffer.concat([
    encodeVarint((field << 3) | 2),
    encodeVarint(value.length),
    Buffer.from(value),
  ]);
}

export function pbEncodeString(field: number, value: string): Buffer {
  return pbEncodeBytes(field, Buffer.from(value, 'utf8'));
}

export type PbField =
  | { readonly field: number; readonly kind: 'varint'; readonly value: bigint }
  | { readonly field: number; readonly kind: 'bytes'; readonly value: Buffer };

export function pbParse(data: Uint8Array): PbField[] {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const out: PbField[] = [];
  let i = 0;

  const readVarint = (): bigint | null => {
    let val = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i] ?? 0;
      i += 1;
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return val;
      shift += 7n;
    }
    return null;
  };

  while (i < buf.length) {
    const tag = readVarint();
    if (tag === null) break;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const value = readVarint();
      if (value === null) break;
      out.push({ field, kind: 'varint', value });
    } else if (wire === 2) {
      const lenBig = readVarint();
      if (lenBig === null) break;
      const len = Number(lenBig);
      if (i + len > buf.length) break;
      out.push({ field, kind: 'bytes', value: buf.subarray(i, i + len) });
      i += len;
    } else {
      break;
    }
  }
  return out;
}

export function snappyCompress(data: Uint8Array): Buffer {
  const parts: Buffer[] = [encodeVarint(data.length)];
  let i = 0;
  while (i < data.length) {
    const chunkLen = Math.min(65536, data.length - i);
    const ln = chunkLen - 1;
    if (ln < 60) {
      parts.push(Buffer.from([ln << 2]));
    } else if (ln < 256) {
      parts.push(Buffer.from([60 << 2, ln]));
    } else {
      parts.push(Buffer.from([61 << 2, ln & 0xff, (ln >> 8) & 0xff]));
    }
    parts.push(Buffer.from(data.subarray(i, i + chunkLen)));
    i += chunkLen;
  }
  return Buffer.concat(parts);
}

export function snappyDecompress(data: Uint8Array): Buffer {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let i = 0;
  // Skip uncompressed length varint
  while (i < buf.length) {
    const b = buf[i] ?? 0;
    i += 1;
    if ((b & 0x80) === 0) break;
  }
  const out: number[] = [];
  while (i < buf.length) {
    const tag = buf[i] ?? 0;
    i += 1;
    const type = tag & 3;
    if (type === 0) {
      let len = tag >> 2;
      if (len >= 60) {
        const nb = len - 59;
        len = 0;
        for (let k = 0; k < nb && i + k < buf.length; k += 1) {
          len |= (buf[i + k] ?? 0) << (8 * k);
        }
        i += nb;
      }
      len += 1;
      const end = Math.min(buf.length, i + len);
      for (let p = i; p < end; p += 1) out.push(buf[p] ?? 0);
      i = end;
    } else {
      let len = 0;
      let offset = 0;
      if (type === 1) {
        len = ((tag >> 2) & 7) + 4;
        offset = ((tag >> 5) << 8) | (buf[i] ?? 0);
        i += 1;
      } else if (type === 2) {
        len = (tag >> 2) + 1;
        offset = (buf[i] ?? 0) | ((buf[i + 1] ?? 0) << 8);
        i += 2;
      } else {
        len = (tag >> 2) + 1;
        offset =
          (buf[i] ?? 0) |
          ((buf[i + 1] ?? 0) << 8) |
          ((buf[i + 2] ?? 0) << 16) |
          ((buf[i + 3] ?? 0) << 24);
        i += 4;
      }
      if (offset <= 0 || offset > out.length) break;
      for (let k = 0; k < len; k += 1) {
        out.push(out[out.length - offset] ?? 0);
      }
    }
  }
  return Buffer.from(out);
}
