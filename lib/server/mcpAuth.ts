import { billingEnforced, requirePremium } from './billing';
import { adminCredential, commitWrites, documentDelete, documentWrite, readDocument, ServerError } from './firebaseAdmin';

const TOKEN_PREFIX = 'rpd_mcp_';
const TOKEN_PATTERN = /^rpd_mcp_[A-Za-z0-9_-]{32,96}$/;
const MCP_LIMIT_PER_MINUTE = 60;
const TOKEN_CACHE_SECONDS = 15 * 60;

// Atomically enforces the sliding-window rate limit AND returns any cached UID
// for this token hash in one single Redis HTTP subrequest.
const AUTH_AND_LIMIT_SCRIPT = `local used=tonumber(redis.call('GET',KEYS[1]) or '0')
local previous=tonumber(redis.call('GET',KEYS[2]) or '0')
if used+previous*tonumber(ARGV[2])>=tonumber(ARGV[1]) then return {0,''} end
redis.call('INCR',KEYS[1])
redis.call('PEXPIRE',KEYS[1],120000)
local uid=redis.call('GET',KEYS[3]) or ''
return {1,uid}`;

export type McpTokenInfo = {
  active: boolean;
  prefix: string | null;
  createdAt: number | null;
  endpoint: string;
};

export type McpAuthContext = {
  uid: string;
  warmAuth: boolean;
};

const tokenCacheKey = (tokenHash: string) => `repday:mcp:token:v1:${tokenHash}`;

async function redisCommand<T = any>(command: unknown[]): Promise<T | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(3000),
  });
  const payload = await response.json() as { result?: T; error?: string };
  if (!response.ok || payload.error) throw new Error(payload.error || 'Redis command failed');
  return payload.result ?? null;
}

export async function invalidateMcpTokenCache(tokenHash: string | null | undefined): Promise<void> {
  if (!tokenHash || tokenHash.length !== 64) return;
  try {
    await redisCommand(['DEL', tokenCacheKey(tokenHash)]);
  } catch { /* Token cache also expires automatically. */ }
}

export function mcpEndpointUrl(request?: Request): string {
  const configured = process.env.EXPO_PUBLIC_API_URL?.replace(/\/+$/, '');
  if (configured) return `${configured}/api/mcp`;
  if (request) {
    try {
      return `${new URL(request.url).origin}/api/mcp`;
    } catch { /* fall back to production origin */ }
  }
  return 'https://repday.expo.app/api/mcp';
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export async function hashMcpToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function generateRawMcpToken(): { token: string; prefix: string } {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = `${TOKEN_PREFIX}${toBase64Url(bytes)}`;
  return { token, prefix: token.slice(0, 14) };
}

async function checkRateLimitAndCachedUid(tokenHash: string): Promise<string | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    if (billingEnforced()) throw new ServerError(503, 'MCP request rate limiter is unavailable.');
    return null;
  }
  const now = Date.now();
  const window = Math.floor(now / 60000);
  const ratePrefix = `repday:mcp:rate:v1:${tokenHash.slice(0, 24)}`;
  try {
    const result = await redisCommand<[number, string]>([
      'EVAL',
      AUTH_AND_LIMIT_SCRIPT,
      3,
      `${ratePrefix}:${window}`,
      `${ratePrefix}:${window - 1}`,
      tokenCacheKey(tokenHash),
      MCP_LIMIT_PER_MINUTE,
      1 - (now % 60000) / 60000,
    ]);
    if (!Array.isArray(result) || !(result[0] === 0 || result[0] === 1)) {
      throw new Error('Invalid limiter response');
    }
    if (result[0] === 0) throw new ServerError(429, 'Too many MCP requests. Wait a moment and retry.');
    const cachedUid = typeof result[1] === 'string' && /^[\w-]{1,128}$/.test(result[1]) ? result[1] : null;
    return cachedUid;
  } catch (error) {
    if (error instanceof ServerError) throw error;
    throw new ServerError(503, 'MCP request limit service is unavailable. Please retry.');
  }
}

export async function getMcpTokenInfo(uid: string, request?: Request): Promise<McpTokenInfo> {
  if (!adminCredential()) throw new ServerError(503, 'MCP storage is not configured.');
  const meta = await readDocument(`mcpUsers/${uid}`);
  const active = typeof meta?.tokenHash === 'string' && meta.tokenHash.length === 64;
  return {
    active,
    prefix: active && typeof meta?.prefix === 'string' ? meta.prefix : null,
    createdAt: active && typeof meta?.createdAt === 'number' ? meta.createdAt : null,
    endpoint: mcpEndpointUrl(request),
  };
}

export async function rotateMcpToken(uid: string, request?: Request): Promise<McpTokenInfo & { token: string }> {
  if (!adminCredential()) throw new ServerError(503, 'MCP storage is not configured.');
  await requirePremium(uid);
  const previous = await readDocument(`mcpUsers/${uid}`);
  const oldHash = typeof previous?.tokenHash === 'string' && previous.tokenHash.length === 64 ? previous.tokenHash : null;
  const { token, prefix } = generateRawMcpToken();
  const tokenHash = await hashMcpToken(token);
  const createdAt = Date.now();
  const writes: unknown[] = [];
  if (oldHash && oldHash !== tokenHash) {
    writes.push(documentDelete(`mcpTokens/${oldHash}`));
  }
  writes.push(
    documentWrite(`mcpTokens/${tokenHash}`, { uid, prefix, createdAt }),
    documentWrite(`mcpUsers/${uid}`, { tokenHash, prefix, createdAt }),
  );
  await commitWrites(writes);
  if (oldHash && oldHash !== tokenHash) await invalidateMcpTokenCache(oldHash);
  return { active: true, prefix, createdAt, endpoint: mcpEndpointUrl(request), token };
}

export async function revokeMcpToken(uid: string, request?: Request): Promise<McpTokenInfo> {
  if (!adminCredential()) throw new ServerError(503, 'MCP storage is not configured.');
  const previous = await readDocument(`mcpUsers/${uid}`);
  const oldHash = typeof previous?.tokenHash === 'string' && previous.tokenHash.length === 64 ? previous.tokenHash : null;
  const writes: unknown[] = [];
  if (oldHash) writes.push(documentDelete(`mcpTokens/${oldHash}`));
  if (previous) writes.push(documentDelete(`mcpUsers/${uid}`));
  if (writes.length) await commitWrites(writes);
  if (oldHash) await invalidateMcpTokenCache(oldHash);
  return { active: false, prefix: null, createdAt: null, endpoint: mcpEndpointUrl(request) };
}

export async function purgeMcpToken(uid: string): Promise<void> {
  if (!adminCredential()) return;
  try {
    await revokeMcpToken(uid);
  } catch { /* Account deletion should not fail if no MCP token existed. */ }
}

export async function authenticateMcpRequest(request: Request): Promise<McpAuthContext> {
  if (!adminCredential()) throw new ServerError(503, 'MCP server is not configured.');
  const rawToken = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
  if (!TOKEN_PATTERN.test(rawToken)) {
    throw new ServerError(401, 'Missing or invalid Repday MCP token. Generate one in Repday → Profile → Connect AI Agent.');
  }
  const tokenHash = await hashMcpToken(rawToken);
  const cachedUid = await checkRateLimitAndCachedUid(tokenHash);
  let uid = cachedUid;
  const warmAuth = cachedUid !== null;
  if (!uid) {
    const record = await readDocument(`mcpTokens/${tokenHash}`);
    uid = typeof record?.uid === 'string' && /^[\w-]{1,128}$/.test(record.uid) ? record.uid : null;
    if (!uid) {
      throw new ServerError(401, 'Invalid or revoked Repday MCP token.');
    }
    try {
      await redisCommand(['SET', tokenCacheKey(tokenHash), uid, 'EX', TOKEN_CACHE_SECONDS]);
    } catch { /* Firestore remains authoritative if cache write fails. */ }
  }
  await requirePremium(uid);
  return { uid, warmAuth };
}
