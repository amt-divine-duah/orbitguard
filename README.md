# OrbitGuard — Agent Spend Firewall + Live Inspector on Stellar

> **"Privacy.com + Datadog for AI Agents on Stellar."**

Built for **Stellar Hacks: Full Orbit** (Protocol 30 "Bell").

OrbitGuard is the security and observability layer that lets developers safely give AI agents real budgets on Stellar **without ever handing over raw master private keys**. All spending guardrails are enforced **on-chain** inside a Soroban smart contract:

- **Per-transaction cap (`max_per_tx`)**
- **Rolling 24-hour budget (`daily_limit`)** tracked in $O(1)$ bounded hourly buckets
- **Merchant allowlist (`allowed_merchants`)** — payments to untrusted addresses revert on-chain
- **Instant on-chain Kill Switch (`revoke_agent` / `reactivate_agent`)**
- **Drop-in x402 TypeScript `fetch` wrapper** that intercepts HTTP `402 Payment Required`, settles through OrbitGuard on Stellar Testnet using *only* the agent's restricted key, attaches `X-PAYMENT: <txHash>`, and logs every approved or blocked attempt with exact Soroban error codes.

---

## Live Stellar Testnet Deployment

| Artifact | Value |
|---|---|
| **Network** | Stellar Testnet (Protocol 30 "Bell") |
| **OrbitGuard Contract ID** | `CBIL55SYIDPVT22QPWUTNXIP4KY2WKIDPDAQSCBC6YAAJA57PMCNF7NO` |
| **Stellar Expert** | https://stellar.expert/explorer/testnet/contract/CBIL55SYIDPVT22QPWUTNXIP4KY2WKIDPDAQSCBC6YAAJA57PMCNF7NO |
| **Default Demo Token** | Native XLM SEP-41 SAC (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`) — auto-funded via Friendbot with zero manual faucets |
| **Testnet USDC Support** | Drop-in SEP-41 compatible: set `ORBITGUARD_TOKEN_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

---

## One-Command Run (For Judges)

### Prerequisites
- **Node.js `>= 22.18`** (tested on Node `26.14.0` / npm `11.21.3`)
- **Rust (`stable` + `wasm32v1-none`)** & **Stellar CLI `30.x`** (only needed if deploying a fresh vault or rebuilding the contract)

### 1. Install, Deploy Fresh Testnet Vault & Launch Everything

```bash
npm install
npm run setup:testnet   # Funds 4 Testnet accounts via Friendbot, deploys contract, funds vault, sets policy
npm run dev             # Starts Demo x402 API (:4020) + OrbitGuard Proxy (:4021) + Dashboard (:5173)
```

Then open **http://127.0.0.1:5173** and click **▶ Run Demo Agent** to watch 5 live Stellar Testnet steps in ~25 seconds:

1. `GET /api/market-sentiment` (`2.50 XLM`, approved merchant) → **APPROVED & settled on Stellar Testnet** (`HTTP 200`, verified by `demo-api` via Soroban RPC)
2. `GET /api/market-sentiment` (`2.50 XLM`, approved merchant) → **APPROVED & settled on Stellar Testnet** (`5.00 / 10.00 XLM` spent in rolling 24h window)
3. `GET /api/untrusted-scraper` (`2.50 XLM`, unapproved merchant) → **BLOCKED on-chain** (`MerchantNotAllowed #4`)
4. `GET /api/deep-research` (`6.00 XLM`, exceeds `5.00 XLM` per-tx cap) → **BLOCKED on-chain** (`MaxPerTxExceeded #5`)
5. **Kill Switch engaged** (`revoke_agent()` settled on Testnet) → retry `/api/market-sentiment` **BLOCKED on-chain** (`AgentRevoked #3`)

---

## Architecture

```text
┌───────────────────┐     HTTP 402 + terms     ┌──────────────────────────────┐
│  AI Agent / Demo  │ ◄──────────────────────► │  packages/demo-api (:4020)   │
│  (uses drop-in    │  retries w/ X-PAYMENT    │  Verifies txHash on Soroban  │
│  orbitGuardFetch) │                          │  RPC before serving data     │
└────────┬──────────┘                          └──────────────────────────────┘
         │ signs pay() with restricted Agent key ONLY
         ▼
┌──────────────────────────────┐     SSE live feed + Owner Controls     ┌──────────────────────────────┐
│  packages/proxy (:4021)      │ ◄────────────────────────────────────► │  apps/dashboard (:5173)      │
│  x402 SDK + Telemetry Server │                                        │  Kill Switch, Allowlist,     │
└────────┬─────────────────────┘                                        │  Budget Gauge & Tx Inspector │
         │ Soroban RPC (Protocol 30)                                    └──────────────────────────────┘
         ▼
┌──────────────────────────────────────────────────────────┐
│  contracts/orbitguard (Soroban Rust Vault & Policy)      │
│  • Atomic __constructor(owner, token)                    │
│  • Checks-Effects-Interactions on pay()                  │
│  • O(1) 24-bucket rolling spend window                   │
│  • Typed OrbitGuardError (#1-#9) + #[contractevent]s     │
└──────────────────────────────────────────────────────────┘
```

### Monorepo Layout

- `contracts/orbitguard/` — Soroban Rust Vault & Policy smart contract (`soroban-sdk = "30"`)
  - `src/lib.rs` — Vault treasury, policy guardrails, rolling 24h spend window, and `pay()` execution
  - `src/types.rs` — Storage keys, policies, hourly buckets, receipts, and typed `OrbitGuardError` codes
  - `src/events.rs` — Protocol 30 `#[contractevent]` definitions (`PaymentApproved`, `PolicyUpdated`, `AgentRevoked`, etc.)
  - `src/test.rs` — 8 host-side unit tests covering auth, rolling window expiry, allowlists, Kill Switch, and XDR event emission
- `packages/proxy/` — `@orbitguard/proxy`: reusable `createOrbitGuardFetch()` x402 wrapper, typed `@stellar/stellar-sdk` client, and local Control/SSE Telemetry API
- `packages/demo-api/` — `@orbitguard/demo-api`: zero-dependency paid x402 API server with real Stellar Testnet RPC payment verification & replay protection
- `apps/dashboard/` — `@orbitguard/dashboard`: React 19 + Vite 8 Control & Inspector UI
- `scripts/testnet-setup.mjs` — Automated Friendbot + contract deploy + vault funding + policy setup
- `scripts/dev.mjs` — Zero-dependency one-command multi-service launcher

---

## Contract Build & Tests

```bash
npm run contract:test    # Runs 8 Soroban Rust unit tests (cargo test)
npm run contract:build   # Compiles Protocol 30 WASM (stellar contract build)
npm run typecheck        # Typechecks all TypeScript workspaces
npm run build            # Builds production dashboard bundle
```

---

## Using the Drop-In x402 SDK in Any AI Agent

```ts
import { AgentStellarClient, createOrbitGuardFetch } from "@orbitguard/proxy";

// Agent SDK holds ONLY `agentSecretKey` — never receives `OWNER_SECRET_KEY`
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

// Transparently validates 402 terms -> OrbitGuardVault.pay() -> X-PAYMENT retry
const { response, auditEvent } = await guardedFetch("http://127.0.0.1:4020/api/market-sentiment");
```

---

## Using the OrbitGuard MCP Server (Claude Desktop / Cursor / T3 Code)

OrbitGuard ships with a zero-dependency **Model Context Protocol (MCP)** stdio server ([packages/proxy/src/mcp.ts](packages/proxy/src/mcp.ts)) that holds **only** `AGENT_SECRET_KEY` (it explicitly deletes `OWNER_SECRET_KEY` and exposes no owner controls).

### Exposed MCP Tools
- `orbitguard_budget_status` — Live on-chain vault balance, limits, rolling 24h spend, allowlist, and Kill Switch status (free read-only simulation).
- `orbitguard_check_payment` — Pure dry-run `can_pay(agent, merchant, amount)` returning allow/block + exact Soroban guardrail code before paying.
- `orbitguard_paid_fetch` — Policy-guarded HTTP `fetch` that intercepts HTTP `402`, settles on Stellar via `OrbitGuardVault.pay()`, retries with `X-PAYMENT`, and returns the API payload + Stellar Expert tx link (or block reason).

### Run Standalone
```bash
npm run mcp
```

### MCP Client Config Example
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

## Security Architecture

- **Strict key isolation:** `@orbitguard/proxy`'s public SDK entrypoint (`AgentStellarClient` + `createOrbitGuardFetch`) is side-effect-free and requires *only* `agentSecretKey` — it never loads `.env` or touches `OWNER_SECRET_KEY`. `scripts/dev.mjs` strips secret keys from `demo-api` and `dashboard`.
- **Minimal agent gas wallet + Stellar Fee-Bump sponsorship:** `scripts/testnet-setup.mjs` provisions the Agent account via Owner `createAccount(5 XLM)` rather than Friendbot-funding it with 10,000 unguarded XLM, and `packages/proxy/src/server.ts` sponsors outer gas via Stellar **Fee-Bump Transactions** (`TransactionBuilder.buildFeeBumpTransaction`) without ever signing inner Soroban auth entries.
- **Cryptographic x402 verification:** `packages/demo-api` issues single-use challenge nonces and decodes `PaymentApproved` XDR contract events emitted specifically by `ORBITGUARD_CONTRACT_ID` (verifying merchant, amount, nonce, freshness, and atomic case-normalized replay protection).
- **Hardened local control plane:** `packages/proxy/src/server.ts` enforces Host/Origin allowlists, zero wildcard CORS, `Content-Type: application/json`, 16 KB body limits, SSE client caps, and an ephemeral per-session Bearer token injected automatically by Vite's same-origin proxy.
- **On-chain contract safety:** Conservative 25-bucket rolling >= 24h window, atomic `update_limits()` (cannot overwrite Kill Switch or allowlist), `resource_id <= 128 B`, pure read-only views, and `chmod 0600` `.env` backups.
