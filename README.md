# OrbitGuard — Agent Spend Firewall + Live Inspector on Stellar

> *"Privacy.com + Datadog for AI Agents on Stellar."*

Built for **Stellar Hacks: Full Orbit** (Protocol 30 "Bell").

OrbitGuard lets developers safely give AI agents USDC/XLM budgets on Stellar without handing over master private keys. Spending caps, rolling 24-hour limits, merchant allowlists, and an instant Kill Switch are enforced **on-chain** by a Soroban smart contract, paired with a drop-in x402 TypeScript proxy/SDK and a live Control & Inspector dashboard.

## Monorepo Layout

- `contracts/orbitguard/` — Soroban Rust Vault & Policy smart contract (`soroban-sdk` 30)
- `packages/proxy/` — TypeScript x402 Agent SDK & local proxy (`@stellar/stellar-sdk` 17)
- `packages/demo-api/` — Local mock x402 paid APIs (approved & unapproved endpoints, zero external keys)
- `apps/dashboard/` — React + Vite Control & Inspector UI

## Prerequisites

- Rust (`stable` + `wasm32v1-none` target)
- Stellar CLI `30.x` (`stellar --version`)
- Node.js `>=22.12` (tested on Node `26.14.0` / npm `11.21.3`)

## Quick Start

```bash
# Install workspace dependencies
npm install

# Build and test the Soroban contract
npm run contract:build
npm run contract:test

# Typecheck and build JS/TS workspaces
npm run typecheck
npm run build
```

## Stellar Testnet Reference

- **Protocol:** 30 ("Bell")
- **Testnet USDC (SEP-41):** `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
- **Testnet USDC Issuer:** `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`
