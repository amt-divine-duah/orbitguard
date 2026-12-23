# OrbitGuard: Agent Spend Firewall and Live Inspector on Stellar

> Privacy.com + Datadog for AI Agents on Stellar (Protocol 30 "Bell").

Built for **Stellar Hacks: Full Orbit**.

AI agents are starting to pay for APIs, data feeds, and compute using HTTP 402 (x402). Today, most demos either hand the agent a raw funded private key (one prompt injection drains the wallet) or wrap an off-chain paywall around a normal wallet.

**OrbitGuard is the on-chain spend firewall and live telemetry layer.** You deposit funds into a Soroban smart contract vault, assign an AI agent its own restricted keypair, and enforce hard rules directly on Stellar:

- **Per-transaction cap (`max_per_tx`)** blocks oversized single calls on-chain.
- **Conservative rolling 24-hour cap (`daily_limit`)** tracks spend across 25 hourly buckets so an agent can never double-spend across an hour boundary.
- **Merchant allowlist (`allowed_merchants`)** reverts payments to untrusted addresses before any tokens move.
- **Instant on-chain Kill Switch (`revoke_agent` / `reactivate_agent`)** freezes a misbehaving agent in one ledger.
- **Atomic limit updates (`update_limits`)** change spending caps without ever risking a concurrent Kill Switch overwrite.
- **Drop-in x402 TypeScript SDK + zero-dependency MCP server** so any AI agent (Claude Desktop, Cursor, or custom code) can pay for APIs without ever touching `OWNER_SECRET_KEY`.

![OrbitGuard Control and Live Firewall Inspector Dashboard](docs/screenshots/dashboard-live.png)

---

## Live Stellar Testnet deployment

Every guardrail and transaction in OrbitGuard runs live on Stellar Testnet (Protocol 30).

| Artifact | Value |
|---|---|
| **Network** | Stellar Testnet (Protocol 30 "Bell") |
| **Vault Contract ID** | `CBIL55SYIDPVT22QPWUTNXIP4KY2WKIDPDAQSCBC6YAAJA57PMCNF7NO` |
| **Stellar Expert (Contract)** | https://stellar.expert/explorer/testnet/contract/CBIL55SYIDPVT22QPWUTNXIP4KY2WKIDPDAQSCBC6YAAJA57PMCNF7NO |
| **Sample Settled x402 Tx** | [`282d3e0462…e0feb8`](https://stellar.expert/explorer/testnet/tx/282d3e046230a20b8cca10a4644e02221aed6f2a67a2ebf409a3ca226ae0feb8) (ledger `#6387739`, settled via standalone MCP server) |
| **Default Demo Token** | Native XLM SEP-41 SAC (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`) for zero-CAPTCHA Friendbot funding |
| **Testnet USDC Support** | Any SEP-41 token works; set `ORBITGUARD_TOKEN_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

---

## Run it in 2 minutes (for judges)

### Prerequisites
- **Node.js `>= 22.18`** (uses native TypeScript execution and `process.loadEnvFile`; tested on Node `26.14.0` / npm `11.21.3`)
- **Rust (`stable` + `wasm32v1-none`)** and **Stellar CLI `30.x`** (used by `setup:testnet` to build and deploy a fresh contract)

### Start everything

```bash
npm install
npm run setup:testnet   # Builds WASM, deploys to Testnet, funds vault (25 XLM), provisions 5 XLM agent gas account
npm run dev             # Starts Demo x402 API (:4020), Proxy (:4021), and Dashboard (:5173)
```

Open **http://127.0.0.1:5173** and click **Run Demo Agent**. In ~25 seconds you will watch 5 live Stellar Testnet actions stream into the inspector:

1. `GET /api/market-sentiment` (`2.50 XLM`, approved merchant): settled on Stellar Testnet via Fee-Bump transaction, verified cryptographically by `demo-api`, returns HTTP `200`.
2. `GET /api/market-sentiment` (`2.50 XLM`, approved merchant): second live Testnet settlement; 24h budget bar updates in real time.
3. `GET /api/untrusted-scraper` (`2.50 XLM`, unapproved merchant): blocked on-chain in ~120ms (`MERCHANT_NOT_ALLOWED #4`), zero tokens moved.
4. `GET /api/deep-research` (`6.00 XLM`, exceeds `5.00 XLM` per-tx cap): blocked on-chain in ~120ms (`MAX_PER_TX_EXCEEDED #5`).
5. **Kill Switch engaged** (`revoke_agent()` confirmed on Testnet): retrying `/api/market-sentiment` immediately fails on-chain (`AGENT_REVOKED #3`).

---

## Architecture

```text
+-----------------------+     HTTP 402 + nonce     +----------------------------------+
|  AI Agent / Demo /    | <----------------------> |  packages/demo-api (:4020)       |
|  MCP Client           |  retries w/ X-PAYMENT    |  Decodes PaymentApproved XDR     |
|  (Agent key ONLY)     |                          |  events + nonce via Soroban RPC  |
+-----------+-----------+                          +----------------------------------+
            | signs pay() with restricted Agent key
            v
+-----------------------------------+    SSE + Bearer Auth    +-----------------------------------+
|  packages/proxy (:4021)           | <---------------------> |  apps/dashboard (:5173)           |
|  SDK, Fee-Bump Sponsor, SSE Feed  |    (Vite dev proxy)     |  Budget Gauge, Kill Switch,       |
+-----------+-----------------------+                         |  Allowlist & Live Event Filter    |
            | Soroban RPC (Protocol 30)                       +-----------------------------------+
            v
+-------------------------------------------------------------------------+
|  contracts/orbitguard (Soroban Rust Vault & Policy Contract)            |
|  - Atomic __constructor(owner, token)                                   |
|  - Checks-Effects-Interactions on pay() + token.try_transfer()          |
|  - 25-bucket conservative rolling >= 24h spend window                   |
|  - Typed OrbitGuardError (#1-#11) + Protocol 30 #[contractevent]s       |
+-------------------------------------------------------------------------+
```

### Monorepo map

- `contracts/orbitguard/src/lib.rs` — `OrbitGuardVault` contract (treasury, policies, `update_limits`, Kill Switch, rolling window, `pay`, pure read views).
- `contracts/orbitguard/src/types.rs` & `events.rs` — Storage keys, policies, receipts, typed errors `#1` to `#11`, and Protocol 30 events (`PaymentApproved`, `MerchantAllowed`, `MerchantRemoved`, `AgentRevoked`, `AgentReactivated`, `PolicyUpdated`).
- `contracts/orbitguard/src/test.rs` — 9 Rust unit tests pinning exact `env.auths()` principals, 23h boundary attack prevention, atomic `update_limits`, 128-byte `resource_id` cap, 64-merchant cap, and multi-agent isolation.
- `packages/demo-api/src/index.ts` — Paid x402 API server issuing 5-minute single-use nonces and verifying `PaymentApproved` XDR contract events directly against Soroban RPC.
- `packages/proxy/src/index.ts`, `fetch.ts`, `stellar.ts`, `errors.ts` — Side-effect-free agent SDK (`AgentStellarClient`, `createOrbitGuardFetch`).
- `packages/proxy/src/server.ts` — Hardened local control server, Fee-Bump sponsor, SSE telemetry stream, and 5-step demo orchestrator.
- `packages/proxy/src/mcp.ts` — Standalone zero-dependency MCP stdio server for AI agents.
- `apps/dashboard/` — React 19 + Vite 8 Control and Inspector UI.
- `scripts/testnet-setup.mjs` & `scripts/dev.mjs` — Automated Testnet deployer and least-privilege multi-service launcher.

---

## Using the TypeScript SDK in any AI agent

```ts
import { AgentStellarClient, createOrbitGuardFetch } from "@orbitguard/proxy";

// Holds ONLY agentSecretKey. Never sees OWNER_SECRET_KEY.
const guardedFetch = createOrbitGuardFetch({
  stellar: new AgentStellarClient({
    contractId,
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    agentSecretKey,
  }),
  expectedNetwork: "testnet",
  expectedContractId: contractId,
  expectedTokenId: tokenId,
  tokenSymbol: "XLM",
  tokenDecimals: 7,
  onEvent: (auditEvent) => console.log(auditEvent),
});

// Validates HTTP 402 terms -> settles via OrbitGuardVault.pay() -> retries with X-PAYMENT
const { response, auditEvent } = await guardedFetch("http://127.0.0.1:4020/api/market-sentiment");
```

---

## Using the OrbitGuard MCP server (Claude Desktop / Cursor / T3 Code)

OrbitGuard includes a zero-dependency Model Context Protocol (MCP) stdio server (`packages/proxy/src/mcp.ts`) that deletes `OWNER_SECRET_KEY` on startup and exposes only restricted agent tools:

- `orbitguard_budget_status` — Free read-only snapshot of vault balance, limits, rolling 24h spend, allowlist, and Kill Switch status.
- `orbitguard_check_payment` — Free dry-run `can_pay(agent, merchant, amount)` returning allow/block and the exact Soroban guardrail code.
- `orbitguard_paid_fetch` — Policy-guarded `http`/`https` fetch with optional per-call `maxAmount` cap that settles HTTP `402` via Stellar and returns the API data plus Stellar Expert link.

```json
{
  "mcpServers": {
    "orbitguard": {
      "command": "node",
      "args": ["/path/to/orbitguard/packages/proxy/src/mcp.ts"],
      "env": {
        "ORBITGUARD_CONTRACT_ID": "CBIL55SYIDPVT22QPWUTNXIP4KY2WKIDPDAQSCBC6YAAJA57PMCNF7NO",
        "AGENT_SECRET_KEY": "S..."
      }
    }
  }
}
```

---

## Security hardening highlights

OrbitGuard underwent a multi-model adversarial security audit and live end-to-end verification:

- **Strict key isolation:** The public `@orbitguard/proxy` SDK and `mcp.ts` never import `OwnerStellarClient` or read `OWNER_SECRET_KEY`. `scripts/dev.mjs` strips secret keys from `demo-api` and `dashboard`.
- **No unguarded agent fee wallet:** `scripts/testnet-setup.mjs` provisions the Agent account via Owner `createAccount(5 XLM)` rather than Friendbot-funding it with 10,000 unguarded XLM, and `server.ts` sponsors outer gas with Stellar Fee-Bump Transactions without signing inner Soroban auth entries.
- **Cryptographic x402 verification:** `demo-api` verifies `PaymentApproved` XDR events emitted specifically by `ORBITGUARD_CONTRACT_ID`, checks merchant, amount, 5-minute freshness, and a single-use challenge nonce, and reserves lowercase tx hashes synchronously before awaiting RPC (blocking case-variation and concurrent TOCTOU replays).
- **Locked-down local control plane:** `server.ts` has zero wildcard CORS, enforces loopback `Host`/`Origin`, `Content-Type: application/json`, 16 KB body caps, SSE client caps, and an ephemeral per-session Bearer token injected automatically by Vite's same-origin proxy.
- **On-chain contract safety:** Atomic `__constructor`, conservative 25-bucket rolling >= 24h window, atomic `update_limits()`, 128-byte `resource_id` limit, pure read-only views, and `chmod 0600` `.env` handling.

---

## Build and test commands

```bash
npm run contract:test    # 9 Soroban Rust unit tests (cargo test)
npm run contract:build   # Protocol 30 optimized WASM (stellar contract build)
npm run typecheck        # TypeScript 7 strict check across all 3 workspaces
npm run build            # Vite 8 production dashboard build
npm run mcp              # Run standalone agent-only MCP stdio server
```
