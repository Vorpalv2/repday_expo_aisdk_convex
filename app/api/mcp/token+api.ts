import { requirePremium } from '../../../lib/server/billing';
import { billingError, billingResponse, billingUser } from '../../../lib/server/billingAuth';
import { getMcpTokenInfo, revokeMcpToken, rotateMcpToken } from '../../../lib/server/mcpAuth';

export async function GET(request: Request) {
  try {
    const { uid } = await billingUser(request, 'billing', false);
    await requirePremium(uid);
    return billingResponse(await getMcpTokenInfo(uid, request));
  } catch (error) {
    return billingError(error, 'mcp-token');
  }
}

export async function POST(request: Request) {
  try {
    const { uid } = await billingUser(request, 'billing', true);
    return billingResponse(await rotateMcpToken(uid, request));
  } catch (error) {
    return billingError(error, 'mcp-token');
  }
}

export async function DELETE(request: Request) {
  try {
    const { uid } = await billingUser(request, 'billing', true);
    return billingResponse(await revokeMcpToken(uid, request));
  } catch (error) {
    return billingError(error, 'mcp-token');
  }
}
