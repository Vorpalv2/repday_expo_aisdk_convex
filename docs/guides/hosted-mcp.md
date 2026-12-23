# Building Repday’s Hosted Remote MCP Server — Step-by-Step Guide

If you’ve built a basic local MCP server before, you’re used to a Node.js script running on your laptop over `stdio` with one hardcoded user and zero scaling limits. Turning that into a **multi-user, hosted, subscription-gated Remote MCP** at `https://repday.expo.app/api/mcp` introduces five real-world constraints that shape every step below:

1. **Stateless edge runtime (EAS Hosting / Cloudflare Workers):** No long-lived Node processes, no local filesystem, Web Crypto only, and a strict **10 outbound HTTP subrequest cap** per cold request.
2. **Multi-tenant authentication:** External AI agents (Antigravity, Claude, Cursor) can’t refresh 1-hour Firebase ID tokens — users need long-lived, revocable personal Bearer tokens.
3. **Subscription enforcement:** Access must check **Repday Plus** on every request and stop immediately when a subscription expires or is revoked.
4. **Data consistency with the mobile/web app:** When an agent edits a split, Repday’s local revision cache (`splitsRevision`) and `setTargets` overrides must stay in sync so your phone sees the change right away.
5. **Client UX:** Subscribers need a safe “show once, copy config, rotate, revoke” flow inside Profile.

```mermaid
flowchart LR
    A[AI Agent\nAntigravity / Claude / Cursor] -->|POST /api/mcp\nBearer rpd_mcp_...| B[app/api/mcp+api.ts]
    B --> C[lib/server/mcpAuth.ts\nSHA-256 hash lookup\nPlus check + Redis rate limit]
    C --> D[lib/server/mcpServer.ts\nJSON-RPC 2.0 Streamable HTTP\n17 tools + 2 resources]
    D --> E[(Firestore REST\nusers/uid/...)]
    U[Repday Profile UI\nMcpAccessCard.tsx] -->|Firebase ID Token\nGET/POST/DELETE /api/mcp/token| F[app/api/mcp/token+api.ts]
    F --> C
```

---

## Step 1: Add Ordered Firestore Queries on the Server

**File:** `lib/server/firebaseAdmin.ts`

Repday’s server-side Firestore adapter previously only had `readDocument` and `listDocuments` (which pulls up to 1,000 unsorted documents). For MCP tools like `get_recent_workouts` and `get_exercise_progression`, pulling an entire workout history unsorted wastes reads and latency.

**What we added:**
- `queryDocuments(parent, collectionId, { orderByField, direction, limit })` using Firestore’s REST `:runQuery` endpoint.
- Now `get_recent_workouts({ limit: 10 })` fetches the 10 newest sessions (`orderBy: startedAt DESC`, `limit: 10`) in **1 single HTTP subrequest**.

---

## Step 2: Build Personal MCP Token Auth, Plus Gating & Rate Limiting

**File:** `lib/server/mcpAuth.ts`  
**Also updated:** `lib/server/billing.ts`

### Why not Firebase ID tokens?
Firebase ID tokens expire after 1 hour. MCP clients expect a static Bearer token in their config file (`Authorization: Bearer ...`) that keeps working until the user rotates or revokes it.

### How the token model works
1. **Token generation:** Generate 32 cryptographically random bytes using Web Crypto (`crypto.getRandomValues`) and encode them as `rpd_mcp_<base64url>`.
2. **Hash-only storage (like passwords or GitHub PATs):** We never store the plaintext token in Firestore. We hash it with `crypto.subtle.digest('SHA-256', ...)` and write two small server-owned documents in one atomic `commitWrites` batch:
   - `mcpTokens/{sha256Hash}` → `{ uid, prefix, createdAt }` (used to authenticate incoming MCP calls in 1 read)
   - `mcpUsers/{uid}` → `{ tokenHash, prefix, createdAt }` (used by Profile UI to show status and let rotation/revocation find and delete the old hash)
3. **Why no `firestore.rules` change was needed:** `firestore.rules` is default-deny for top-level collections not explicitly matched, so clients can never read or write `mcpTokens` or `mcpUsers` — only the server Admin REST adapter can.
4. **Every `/api/mcp` request runs `authenticateMcpRequest(request)`:**
   1. Checks `Authorization: Bearer rpd_mcp_...` format (rejects invalid shapes before touching Firestore).
   2. Hashes the token with SHA-256 and runs **one atomic Upstash Redis Lua `EVAL`** that simultaneously checks the **60 req/min** sliding-window rate limit *and* reads any cached `uid` (`repday:mcp:token:v1:{hash}`, 15-min TTL, immediately deleted on rotate/revoke).
   3. On a cache miss, reads `mcpTokens/{hash}` from Firestore (1 read) and caches it in Redis; warm calls do **0 Firestore auth reads**.
   4. Calls `requirePremium(uid)` — reuses Repday’s existing Redis-cached billing check (`lib/server/billingCache.ts`), so both paid Plus and Complimentary accounts work, and expired accounts immediately receive HTTP `402`.
5. **Account deletion without breaking the 10-call budget:** In `lib/server/billing.ts`, `delete-account+api` already uses exactly 10/10 outbound calls on a cold worker. Instead of adding an extra read, `purgeBillingRecords(uid)` appends `documentDelete('mcpUsers/' + uid)` into the existing `commitWrites` batch (0 extra HTTP calls), and deleting `billingAccounts/{uid}` immediately causes `requirePremium(uid)` to reject any leftover token with `402`.

---

## Step 3: Implement Stateless Streamable HTTP MCP (No Heavy SDK Needed)

**Files:** `lib/server/mcpServer.ts`, `app/api/mcp+api.ts`

A common trap when deploying MCP to Cloudflare Workers / Expo EAS Hosting is importing Node-oriented MCP transports that expect long-lived sockets, Express streams, or `node:http`. Under the **MCP Streamable HTTP** specification, a stateless server only needs a clean **JSON-RPC 2.0 `POST` handler** returning `application/json` (and `202 Accepted` for notifications).

### Protocol methods handled in `handleMcpRpc()`
| JSON-RPC Method | What it returns |
| --- | --- |
| `initialize` | Negotiated `protocolVersion` (`2025-03-26`), `serverInfo` (`repday`), `capabilities` (`tools`, `resources`), and brief `instructions` telling the agent weights are stored in `kg`. |
| `notifications/*` | Returns `null` → route responds with HTTP `202 Accepted` (empty body, per spec). |
| `ping` | Empty `{}` result. |
| `tools/list` | All 17 tool definitions with JSON Schema `inputSchema` and `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`). |
| `tools/call` | Validates arguments with **Zod**, runs the tool scoped strictly to the authenticated `uid`, and returns both `content: [{ type: 'text', text }]` and `structuredContent`. Validation or domain errors return `isError: true` cleanly instead of crashing the session. |
| `resources/list` & `resources/read` | Exposes `repday://summary` and `repday://splits` as JSON resources. |

### The HTTP route (`app/api/mcp+api.ts`)
- `OPTIONS`: CORS preflight (`204`).
- `GET`: Returns `405 Method Not Allowed` (tells MCP clients this server uses stateless POST responses rather than an unprompted SSE stream).
- `DELETE`: Returns `200` (stateless session close).
- `POST`: Authenticates the Bearer token first (mapping HTTP `401` / `402` / `429` to JSON-RPC error codes `-32001` / `-32002` / `-32003`), enforces a 250 KB payload cap, supports single or batched JSON-RPC requests (up to 20), and dispatches to `handleMcpRpc()`.

---

## Step 4: Wire the 17 Tools Safely Into Repday’s Real Data Model

**File:** `lib/server/mcpServer.ts`

This is where “real app integration” matters most. Two Repday-specific details had to be respected so an agent never desyncs the app:

### 1. Reading splits must merge `setTargets`
When you finish a workout in Repday with heavier weights, the app saves lightweight target overrides in `split.setTargets` rather than rewriting the whole split document. If the MCP server only read `split.data`, the agent would see stale weights!
- **Fix:** Reuse `splitSessions()` from `backend/firebase/splitCache.ts` inside `list_splits`, `get_training_summary`, `get_personal_bests`, and `update_split_targets`.

### 2. Writing splits must bump `splitsRevision` within the 10-call Worker cap
Repday clients cache splits locally and only re-download them when `users/{uid}/settings/main.splitsRevision` increments. Meanwhile, the app’s existing `saveSplits()` transaction uses 5 HTTP calls (`beginTransaction` + 3 reads + `commit`) to enforce the free-tier 6-split race guard — which, combined with cold MCP auth (6 calls), would total 11 calls and hit Cloudflare’s 10-subrequest limit!
- **Fix:** Because MCP is **Plus-only** (unlimited splits already verified by `requirePremium(uid)`), `commitSplitWithRevision()` writes the updated split (with `setTargets: {}` cleared) **and** atomically increments `splitsRevision` + updates `splitsMutationId` on `settings/main` in **one single `commitWrites` call**.
- **Result:** Every single read and write tool stays at **6–9 subrequests worst-case cold** (and 3–6 warm), and connected Repday devices with Live Sync pick up agent edits instantly.

### Summary of the 17 exposed tools
- **Read (8):** `get_today_workout` (**only 2 Firestore reads** — `settings/main` + that day’s 1 split doc, or **1 read** on a rest day; supports `dayOffset` `-7..7`, e.g. `0` = today, `1` = tomorrow), `get_active_workout` (**1 read**), `get_training_summary`, `list_splits`, `get_recent_workouts` (default `7`, max `30`, supports `nameFilter` like `"Pull"`), `get_exercise_progression` (default `20`, max `30`, Epley est. 1RM + PR), `get_personal_bests` (default `20`, max `30`, reuses `lib/personalBests.ts`), `search_exercises` (0 DB reads, searches `data/exercises.ts`).
- **2-minute Redis history cache:** Recent history (`repday:mcp:history:v1:{uid}`, up to 30 sessions + `timeZone`/`weightUnit`) is cached for 120 seconds so follow-up calls to `get_recent_workouts`, `get_exercise_progression`, and `get_personal_bests` cost **0 Firestore reads** (and automatically invalidates when `finish_workout` or `delete_workout` mutates history).
- **Live Chat Workout Tracking & History (4 writes + `get_active_workout`):** `start_workout` (**2 reads + 1 write** to `users/{uid}/activeWorkouts/current`), `log_workout_sets` (**1 read + 1 write**, fuzzy-matches exercise names like `"t-bars"` → `"Lever T Bar Row"`, supports `setCount + weight` shorthand keeping planned reps, per-set updates, `completeAll`, or adding a session-only exercise), `finish_workout` (**2 reads + 1 atomic batch** writing `history/{id}`, updating `allTime`/`currentWeek`/`currentMonth` totals, merging `setTargets` + bumping `splitsRevision`, and deleting `activeWorkouts/current`; also supports `discard: true`), `delete_workout` (**2 reads + 1 atomic batch** deleting a completed workout from `history/{id}` and subtracting its volume/sets/count from all-time/weekly/monthly totals).
- **Split & Schedule Writes (5):** `upsert_split`, `update_split_targets`, `set_weekly_plan` (accepts weekday names like `"Thursday"` and either split IDs or split names), `swap_today_and_tomorrow` (reuses `swapAdjacentScheduleOverrides`), `set_today_rest_day`.

---

## Step 5: Add the Token Management Endpoint & Profile UI

**Files:** `app/api/mcp/token+api.ts`, `components/McpAccessCard.tsx`, `app/index.tsx`, `components/SubscriptionPanel.tsx`

1. **`app/api/mcp/token+api.ts`:** Protected by the user’s normal **Firebase ID token** (`billingUser`) + `requirePremium(uid)`:
   - `GET`: Returns `{ active, prefix, createdAt, endpoint }` (never returns a secret).
   - `POST`: Generates/rotates the token and returns the raw `token` **once** in that response.
   - `DELETE`: Deletes both `mcpTokens/{hash}` and `mcpUsers/{uid}`.
2. **`components/McpAccessCard.tsx`:**
   - **Free users** see a gold Plus-branded row (`Connect AI Agent (MCP)`) that opens the Repday Plus popup.
   - **Plus / Complimentary users** get an expandable panel (fetches status lazily only when opened, so Profile loads with 0 extra requests) with:
     - Hosted endpoint URL (`https://repday.expo.app/api/mcp`) + **Copy** button
     - **Generate / Rotate token** button
     - One-time revealed token box with **Copy token** and **Copy config JSON** buttons
     - **Revoke** button with inline confirmation
3. **`components/SubscriptionPanel.tsx`:** Added **Hosted MCP for AI agents** to the Plus benefits list.

---

## Step 6: Test End-to-End Against a Hard 10-Subrequest Cap

**File:** `tests/mcp.test.ts`

Following Repday’s `tests/billing-budget.test.ts` pattern, we built an in-memory Worker fixture that runs the real route modules with a hard `if (++calls > 10) throw` guard and verifies:
- Plus users can generate, rotate, and revoke tokens; **plaintext never appears in Firestore**.
- Free and expired Plus users receive HTTP `402` (JSON-RPC `-32002`).
- Revoked and rotated-out tokens immediately return HTTP `401`.
- `initialize`, `notifications/initialized` (`202`), `tools/list`, `resources/read`, `list_splits` (`setTargets` merge), `get_exercise_progression`, `update_split_targets` (`splitsRevision` increment), `set_weekly_plan`, and `set_today_rest_day` all succeed within **≤ 10 outbound calls**.

Run it anytime with:

```sh
npm run typecheck
node --import tsx --test tests/mcp.test.ts
```

---

## How to Connect Your AI Agent After Deploying

1. Open Repday → **Profile** → **Connect AI Agent (MCP)** → **Generate token**.
2. Click **Copy config JSON** (or paste into your MCP client config):

```json
{
  "mcpServers": {
    "repday": {
      "serverUrl": "https://repday.expo.app/api/mcp",
      "headers": {
        "Authorization": "Bearer rpd_mcp_YOUR_TOKEN_HERE"
      }
    }
  }
}
```

3. Optional `curl` smoke test from your terminal:

```sh
curl -X POST https://repday.expo.app/api/mcp \
  -H "Authorization: Bearer rpd_mcp_YOUR_TOKEN_HERE" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
