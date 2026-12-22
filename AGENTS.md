# Agent instructions — OrbitGuard

OrbitGuard is a Stellar Protocol 30 monorepo combining a Soroban Rust smart contract (`contracts/orbitguard`) with npm workspaces (`packages/proxy`, `packages/demo-api`, `apps/dashboard`).

## Layout

- `Cargo.toml` — Rust workspace root (`soroban-sdk = "30"`)
- `contracts/orbitguard/src/lib.rs` — Soroban Vault & Policy contract (`#![no_std]`)
- `contracts/orbitguard/src/test.rs` — Host-side Soroban unit tests
- `packages/proxy/` — `@orbitguard/proxy`: x402 `fetch` wrapper, Stellar Testnet settlement, and telemetry server
- `packages/demo-api/` — `@orbitguard/demo-api`: zero-dependency mock paid x402 APIs
- `apps/dashboard/` — `@orbitguard/dashboard`: React + Vite Control & Inspector UI

## Build & Test

### Soroban Contract
```sh
stellar contract build
cargo test
```
Do not substitute `cargo build --target wasm32v1-none` for `stellar contract build`; `stellar contract build` applies the flags and metadata Stellar expects. Artifacts land in `target/wasm32v1-none/release/orbitguard.wasm`.

### TypeScript / Dashboard Workspaces
```sh
npm install
npm run typecheck
npm run build
```

## Deploy and Invoke (Testnet)

```sh
stellar contract deploy \
  --wasm target/wasm32v1-none/release/orbitguard.wasm \
  --source-account <identity> \
  --network testnet \
  --alias orbitguard
```

## References
- Stellar x402 docs: https://developers.stellar.org/docs/build/agentic-payments/x402
- Soroban overview: https://developers.stellar.org/docs/build/smart-contracts/overview
- Stellar Lab (Testnet Friendbot & explorer): https://lab.stellar.org
