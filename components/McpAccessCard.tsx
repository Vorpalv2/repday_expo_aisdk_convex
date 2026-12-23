import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';
import { auth } from '../backend/firebase/client';
import { getApiBaseUrl } from '../backend/ai';
import { billingRequest } from '../backend/billing';
import { PLUS_GOLD, PlusBadge } from './SubscriptionPanel';

type McpTokenInfo = {
  active: boolean;
  prefix: string | null;
  createdAt: number | null;
  endpoint: string;
  token?: string;
};

type Palette = {
  ink: string;
  muted: string;
  blue: string;
  surface: string;
  surfaceAlt: string;
  line: string;
  button: string;
  buttonText: string;
};

async function copyText(value: string): Promise<boolean> {
  if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function deleteMcpTokenRequest(): Promise<McpTokenInfo> {
  const user = auth?.currentUser;
  if (!user) throw new Error('Sign in to continue.');
  const idToken = await user.getIdToken();
  const response = await fetch(`${getApiBaseUrl()}/api/mcp/token`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(30000),
  });
  let data: any;
  try { data = await response.json(); } catch { throw new Error('Could not revoke token. Please retry.'); }
  if (!response.ok) throw new Error(data.error || 'Could not revoke token.');
  return data;
}

export function McpAccessCard({
  hasPlusAccess,
  palette,
  onRequirePlus,
  onNotify,
}: {
  hasPlusAccess: boolean;
  palette: Palette;
  onRequirePlus: () => void;
  onNotify: (message: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [info, setInfo] = useState<McpTokenInfo | null>(null);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [error, setError] = useState('');

  const loadInfo = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await billingRequest<McpTokenInfo>('/api/mcp/token');
      setInfo(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load MCP connection status.');
    } finally {
      setLoading(false);
    }
  }, []);

  const toggleOpen = () => {
    if (!hasPlusAccess) {
      onRequirePlus();
      return;
    }
    const next = !expanded;
    setExpanded(next);
    if (next && !info && !loading) void loadInfo();
  };

  const generateToken = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    setConfirmRevoke(false);
    try {
      const created = await billingRequest<McpTokenInfo>('/api/mcp/token', {});
      setInfo(created);
      setRevealedToken(created.token ?? null);
      onNotify(info?.active ? 'MCP token rotated — copy your new token now.' : 'MCP token created — copy it now.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not generate MCP token.');
    } finally {
      setBusy(false);
    }
  };

  const revokeToken = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const cleared = await deleteMcpTokenRequest();
      setInfo(cleared);
      setRevealedToken(null);
      setConfirmRevoke(false);
      onNotify('MCP token revoked.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not revoke MCP token.');
    } finally {
      setBusy(false);
    }
  };

  const endpoint = info?.endpoint || 'https://repday.expo.app/api/mcp';
  const snippet = JSON.stringify(
    {
      mcpServers: {
        repday: {
          serverUrl: endpoint,
          headers: {
            Authorization: `Bearer ${revealedToken || '<YOUR_REPDAY_MCP_TOKEN>'}`,
          },
        },
      },
    },
    null,
    2,
  );

  if (!hasPlusAccess) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Connect AI Agent (MCP), Repday Plus required"
        onPress={onRequirePlus}
        style={{
          minHeight: 64,
          paddingHorizontal: 14,
          paddingVertical: 14,
          marginVertical: 6,
          borderRadius: 18,
          backgroundColor: PLUS_GOLD.background,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
            <Text style={{ fontSize: 17, fontWeight: '600', color: PLUS_GOLD.ink }}>Connect AI Agent (MCP)</Text>
            <PlusBadge premium={false} compact />
          </View>
          <Text style={{ fontSize: 14, marginTop: 4, color: PLUS_GOLD.ink }}>
            Connect Antigravity, Claude, or Cursor directly to your splits, PRs, and schedule.
          </Text>
        </View>
        <Text style={{ fontSize: 16, color: PLUS_GOLD.ink }}>›</Text>
      </Pressable>
    );
  }

  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: palette.line, paddingVertical: 12 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel="Connect AI Agent (MCP)"
        onPress={toggleOpen}
        style={{ paddingHorizontal: 14, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 17, fontWeight: '600', color: palette.ink }}>Connect AI Agent (MCP)</Text>
          <Text style={{ fontSize: 14, color: palette.muted, marginTop: 3 }}>
            {info?.active ? `Active token · ${info.prefix}…` : 'Use Repday directly inside external AI agents'}
          </Text>
        </View>
        <Text style={{ fontSize: 18, color: palette.muted, transform: [{ rotate: expanded ? '180deg' : '0deg' }] }}>⌄</Text>
      </Pressable>

      {expanded && (
        <View style={{ marginTop: 10, marginHorizontal: 10, padding: 14, borderRadius: 18, backgroundColor: palette.surfaceAlt, borderWidth: 1, borderColor: palette.line, gap: 12 }}>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 11, fontWeight: '800', letterSpacing: 0.8, color: palette.muted }}>HOSTED MCP ENDPOINT</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text selectable style={{ flex: 1, fontSize: 13, fontWeight: '700', color: palette.ink }}>{endpoint}</Text>
              {Platform.OS === 'web' && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Copy MCP endpoint URL"
                  onPress={() => void copyText(endpoint).then(ok => onNotify(ok ? 'Endpoint URL copied' : 'Select and copy the URL'))}
                  style={{ paddingHorizontal: 11, minHeight: 32, borderRadius: 12, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.line, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '800', color: palette.blue }}>Copy</Text>
                </Pressable>
              )}
            </View>
          </View>

          {loading ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <ActivityIndicator size="small" color={palette.blue} />
              <Text style={{ fontSize: 13, color: palette.muted }}>Checking token status…</Text>
            </View>
          ) : (
            <>
              <Text style={{ fontSize: 13, lineHeight: 19, color: palette.muted }}>
                {info?.active
                  ? `Active personal token (${info.prefix}…) created ${info.createdAt ? new Date(info.createdAt).toLocaleDateString() : 'recently'}. Rotating replaces the old token immediately.`
                  : 'Generate a personal Bearer token to connect Antigravity, Claude, or Cursor to your Repday splits, history, PRs, and schedule.'}
              </Text>

              {revealedToken && (
                <View style={{ padding: 12, borderRadius: 14, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.blue, gap: 8 }}>
                  <Text style={{ fontSize: 11, fontWeight: '800', letterSpacing: 0.7, color: palette.blue }}>YOUR NEW TOKEN (SHOWN ONCE)</Text>
                  <Text selectable style={{ fontSize: 12, lineHeight: 18, color: palette.ink, fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', web: 'monospace' }) }}>
                    {revealedToken}
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                    {Platform.OS === 'web' && (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => void copyText(revealedToken).then(ok => onNotify(ok ? 'Token copied' : 'Select and copy the token above'))}
                          style={{ flex: 1, minHeight: 38, borderRadius: 12, backgroundColor: palette.blue, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 }}
                        >
                          <Text style={{ fontSize: 13, fontWeight: '800', color: '#fff' }}>Copy token</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => void copyText(snippet).then(ok => onNotify(ok ? 'MCP JSON config copied' : 'Could not copy config'))}
                          style={{ flex: 1, minHeight: 38, borderRadius: 12, backgroundColor: palette.surfaceAlt, borderWidth: 1, borderColor: palette.line, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 }}
                        >
                          <Text style={{ fontSize: 13, fontWeight: '800', color: palette.ink }}>Copy config JSON</Text>
                        </Pressable>
                      </>
                    )}
                  </View>
                </View>
              )}

              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void generateToken()}
                  style={{ flex: 1, minHeight: 44, borderRadius: 15, backgroundColor: palette.button, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, opacity: busy ? 0.6 : 1 }}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color={palette.buttonText} />
                  ) : (
                    <Text style={{ fontSize: 14, fontWeight: '800', color: palette.buttonText }}>
                      {info?.active ? 'Rotate token' : 'Generate token'}
                    </Text>
                  )}
                </Pressable>
                {info?.active && !confirmRevoke && (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => setConfirmRevoke(true)}
                    style={{ minHeight: 44, borderRadius: 15, borderWidth: 1, borderColor: '#d94b4b', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 }}
                  >
                    <Text style={{ fontSize: 14, fontWeight: '800', color: '#d94b4b' }}>Revoke</Text>
                  </Pressable>
                )}
              </View>

              {confirmRevoke && (
                <View style={{ padding: 11, borderRadius: 14, backgroundColor: palette.surface, borderWidth: 1, borderColor: '#d94b4b', gap: 8 }}>
                  <Text style={{ fontSize: 13, lineHeight: 19, color: palette.ink }}>
                    Revoke this token? Any connected AI agent will immediately lose access until you generate a new one.
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <Pressable accessibilityRole="button" disabled={busy} onPress={() => setConfirmRevoke(false)} style={{ flex: 1, minHeight: 38, borderRadius: 12, backgroundColor: palette.surfaceAlt, alignItems: 'center', justifyContent: 'center' }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: palette.ink }}>Cancel</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" disabled={busy} onPress={() => void revokeToken()} style={{ flex: 1, minHeight: 38, borderRadius: 12, backgroundColor: '#d94b4b', alignItems: 'center', justifyContent: 'center' }}>
                      <Text style={{ fontSize: 13, fontWeight: '800', color: '#fff' }}>Confirm revoke</Text>
                    </Pressable>
                  </View>
                </View>
              )}

              {!!error && <Text accessibilityRole="alert" style={{ fontSize: 13, color: '#c34444' }}>{error}</Text>}
            </>
          )}
        </View>
      )}
    </View>
  );
}
