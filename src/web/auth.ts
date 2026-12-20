import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** 定长比较，避免逐字符比较泄露长度和内容。 */
export function sameSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const SCHEME = 'scrypt';
const KEY_LENGTH = 32;

/** 加盐哈希：状态库里只存这个，明文令牌不落盘。 */
export function hashToken(token: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(token, salt, KEY_LENGTH);
  return `${SCHEME}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function verifyTokenHash(token: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split(':');
  if (scheme !== SCHEME || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length !== KEY_LENGTH) return false;
  const actual = scryptSync(token, Buffer.from(saltHex, 'hex'), KEY_LENGTH);
  return timingSafeEqual(actual, expected);
}

/**
 * 看板鉴权。每次请求现取当前令牌：首次打开看板时设置的令牌不用重启就能生效。
 */
export interface WebAuth {
  /** 设置过令牌就要校验 */
  required(): boolean;
  verify(provided: string | undefined): boolean;
}
