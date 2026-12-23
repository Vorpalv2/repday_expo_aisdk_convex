import { billingEnforced, requirePremium } from './billing';
import { adminCredential, commitWrites, documentDelete, documentWrite, readDocument, ServerError } from './firebaseAdmin';

const TOKEN_PREFIX = 'rpd_mcp_';
const TOKEN_PATTERN = /^rpd_mcp_[A-Za-z0-9_-]{32,96}$/;
const MCP_LIMIT_PER_MINUTE = 60;

const LIMIT_SCRIPT = `local used=tonumber(redis.call('GET',KEYS[1]) or '0')
local previous=tonumber(redis.call('GET',KEYS[2]) or '0')
if used+previous*tonumber(ARGV[2])>=tonumber(ARGV[1]) then return 0 end
redis.call('INCR',KEYS[1])
redis.call('PEXPIRE',KEYS[1],120000)
return 1`;

export type McpTokenInfo = {
  active: boolean;
  prefix: string | null;
  createdAt: number | null;
  endpoint: string;
};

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

async function limitMcpRequests(uid: string) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    if (billingEnforced()) throw new ServerError(503, 'MCP request rate limiter is unavailable.');
    return;
  }
  const now = Date.now();
  const window = Math.floor(now / 60000);
  const prefix = `repday:mcp:rate:v1:${uid}`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['EVAL', LIMIT_SCRIPT, 2, `${prefix}:${window}`, `${prefix}:${window - 1}`, MCP_LIMIT_PER_MINUTE, 1 - (now % 60000) / 60000]),
      signal: AbortSignal.timeout(5000),
    });
    const result = await response.json() as { result?: number; error?: string };
    if (!response.ok || result.error || !(result.result === 0 || result.result === 1)) {
      throw new Error('Invalid limiter response');
    }
    if (result.result === 0) throw new ServerError(429, 'Too many MCP requests. Wait a moment and retry.');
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
  const { token, prefix } = generateRawMcpToken();
  const tokenHash = await hashMcpToken(token);
  const createdAt = Date.now();
  const writes: unknown[] = [];
  if (typeof previous?.tokenHash === 'string' && previous.tokenHash.length === 64 && previous.tokenHash !== tokenHash) {
    writes.push(documentDelete(`mcpTokens/${previous.tokenHash}`));
  }
  writes.push(
    documentWrite(`mcpTokens/${tokenHash}`, { uid, prefix, createdAt }),
    documentWrite(`mcpUsers/${uid}`, { tokenHash, prefix, createdAt }),
  );
  await commitWrites(writes);
  return { active: true, prefix, createdAt, endpoint: mcpEndpointUrl(request), token };
}

export async function revokeMcpToken(uid: string, request?: Request): Promise<McpTokenInfo> {
  if (!adminCredential()) throw new ServerError(503, 'MCP storage is not configured.');
  const previous = await readDocument(`mcpUsers/${uid}`);
  const writes: unknown[] = [];
  if (typeof previous?.tokenHash === 'string' && previous.tokenHash.length === 64) {
    writes.push(documentDelete(`mcpTokens/${previous.tokenHash}`));
  }
  if (previous) writes.push(documentDelete(`mcpUsers/${uid}`));
  if (writes.length) await commitWrites(writes);
  return { active: false, prefix: null, createdAt: null, endpoint: mcpEndpointUrl(request) };
}

export async function purgeMcpToken(uid: string): Promise<void> {
  if (!adminCredential()) return;
  try {
    await revokeMcpToken(uid);
  } catch { /* Account deletion should not fail if no MCP token existed. */ }
}

export async function authenticateMcpRequest(request: Request): Promise<{ uid: string }> {
  if (!adminCredential()) throw new ServerError(503, 'MCP server is not configured.');
  const rawToken = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
  if (!TOKEN_PATTERN.test(rawToken)) {
    throw new ServerError(401, 'Missing or invalid Repday MCP token. Generate one in Repday → Profile → Connect AI Agent.');
  }
  const tokenHash = await hashMcpToken(rawToken);
  const record = await readDocument(`mcpTokens/${tokenHash}`);
  const uid = typeof record?.uid === 'string' && /^[\w-]{1,128}$/.test(record.uid) ? record.uid : null;
  if (!uid) {
    throw new ServerError(401, 'Invalid or revoked Repday MCP token.');
  }
  await requirePremium(uid);
  await limitMcpRequests(uid);
  return { uid };
}
