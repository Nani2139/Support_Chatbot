import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_BYTES = 32;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = deriveKey(password, salt, KEY_BYTES, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return [
    "scrypt",
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, nRaw, rRaw, pRaw, saltRaw, keyRaw] = stored.split("$");
  if (scheme !== "scrypt" || keyRaw === undefined) return false;
  const costN = readCost(nRaw, 1 << 20);
  const costR = readCost(rRaw, 32);
  const costP = readCost(pRaw, 16);
  if (costN === undefined || costR === undefined || costP === undefined) return false;
  if (saltRaw === undefined || saltRaw.length === 0) return false;

  let expected: Buffer;
  let salt: Buffer;
  try {
    expected = Buffer.from(keyRaw, "base64url");
    salt = Buffer.from(saltRaw, "base64url");
  } catch {
    return false;
  }
  if (expected.length === 0 || salt.length === 0) return false;

  const actual = deriveKey(password, salt, expected.length, costN, costR, costP);
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function deriveKey(
  password: string,
  salt: Buffer,
  keyLength: number,
  costN: number,
  costR: number,
  costP: number,
): Buffer {
  return scryptSync(password, salt, keyLength, { N: costN, r: costR, p: costP });
}

function readCost(value: string | undefined, max: number): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return undefined;
  return parsed;
}
