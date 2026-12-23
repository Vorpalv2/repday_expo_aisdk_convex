import { authenticateMcpRequest } from '../../lib/server/mcpAuth';
import { handleMcpRpc, type JsonRpcRequest } from '../../lib/server/mcpServer';
import { ServerError } from '../../lib/server/firebaseAdmin';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
  'Cache-Control': 'no-store',
};

function jsonResponse(payload: unknown, status = 200) {
  return Response.json(payload, { status, headers: CORS_HEADERS });
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  return jsonResponse(
    {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'Method not allowed. Send MCP Streamable HTTP JSON-RPC requests via POST.' },
    },
    405,
  );
}

export async function DELETE() {
  return new Response(null, { status: 200, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  let uid: string;
  let warmAuth = false;
  try {
    ({ uid, warmAuth } = await authenticateMcpRequest(request));
  } catch (error) {
    if (error instanceof ServerError) {
      const rpcCode = error.status === 401 ? -32001 : error.status === 402 ? -32002 : error.status === 429 ? -32003 : -32000;
      return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: rpcCode, message: error.message } }, error.status);
    }
    return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Authentication failed.' } }, 503);
  }

  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > 250_000) {
      return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request payload too large.' } }, 413);
    }
    body = JSON.parse(raw);
  } catch {
    return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON.' } }, 400);
  }

  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > 20) {
      return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch must contain between 1 and 20 requests.' } }, 400);
    }
    const results = (await Promise.all(body.map(item => handleMcpRpc(uid, item as JsonRpcRequest, { warmAuth })))).filter(Boolean);
    if (!results.length) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return jsonResponse(results, 200);
  }

  if (!body || typeof body !== 'object') {
    return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } }, 400);
  }

  const response = await handleMcpRpc(uid, body as JsonRpcRequest, { warmAuth });
  if (response === null) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  return jsonResponse(response, 200);
}
