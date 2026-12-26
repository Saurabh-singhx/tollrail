# AGENTS.md — Tollrail Guide for AI Agents & Judges

## Quick Facts
- **Runtime:** Pure Node.js `>= 22.12.0` ES modules (`"type": "module"`). Zero Docker, Rust, or frontend bundler.
- **Protocols:** Dual **`x402 v2`** (`@x402/stellar@2.35.0`) + **`MPP`** (`@stellar/mpp@0.7.1` sponsored pull & direct push).
- **Network:** Stellar Testnet (`stellar:testnet`, Protocol `30` "Bell"). `$0` upfront via Friendbot.
- **Secrets:** Ephemeral keys live only in `.tollrail-local/wallets.json` (`chmod 600`, `.gitignore`d). Never print `S...` keys or commit `.tollrail-local/`, `.env`, or runtime JSON/JSONL ledgers.

## Essential Commands
- `npm install` — Installs root (`@x402/stellar` + `@stellar/stellar-sdk@17.5.0`) and isolated `mpp-runtime/` (`@stellar/mpp@0.7.1` + `@stellar/stellar-sdk@16.4.1` + `mppx@0.6.29`).
- `npm run setup:testnet` — Idempotent Testnet wallet creation/Friendbot funding + `EURC` classic issue + `500 EURC` mint + real `EURC` SAC deployment.
- `npm run demo` — Runs Facilitator (`:4021`) + Dual-Protocol API/Proxy/UI (`:4020`), settles live `x402 EURC`, `x402 XLM`, and `MPP Pull`, verifies all tx hashes on-chain, exits cleanly.
- `npm start` — Same as `demo`, kept alive for browsing `http://127.0.0.1:4020/`.
- `npm run proxy -- --config tollrail.routes.example.json` — Standalone zero-code reverse proxy (`:4022`).
- `npm run pay -- <url> --protocol auto|x402|mpp-pull|mpp-push --asset EURC|XLM --max-spend 0.50 --allow-host localhost --idempotency-key <k> --json` — Autonomous CLI checkout client.
- `npm run mcp` — Runs official `@modelcontextprotocol/server@2.6.0` MCP v2 stdio server (5 Zod-validated tools; stderr-only logging).
- `npm run verify:proofs` — Independently verifies all contracts & TX hashes in `TESTNET_PROOFS.json` against public Horizon & Soroban RPC (zero local secrets).
- `npm test` — Runs `40` unit, adversarial, security, MCP v2 stdio, `getEvents` reconciliation, Playground SSRF/rate-limit, graceful `SIGTERM`, and live Stellar Testnet E2E tests.

## MCP v2 Client Configuration
```json
{
  "mcpServers": {
    "tollrail": {
      "command": "node",
      "args": ["/path/to/tollrail/bin/tollrail-mcp.js"],
      "env": {
        "TOLLRAIL_API_URL": "http://127.0.0.1:4020",
        "TOLLRAIL_ALLOW_HOSTS": "localhost,127.0.0.1"
      }
    }
  }
}
```

## Critical SDK Notes
- **Dual-SDK isolation (`mpp-runtime/`):** `@x402/stellar@2.35.0` requires SDK `^17.4.0`, whereas `@stellar/mpp@0.7.1` uses `js-xdr` v4 `.switch()` methods. `@stellar/stellar-sdk@15.1.0` fails on Protocol 30 `getLatestLedger()` (`unknown StellarValueType member for value 3`), while **`16.4.1`** handles both Protocol 30 and `js-xdr` v4 cleanly.
- **MPP double-serialize:** `@stellar/mpp/charge/client`'s `createCredential()` already returns a serialized `"Payment ..."` header string. Do not re-wrap with `Credential.serialize()`.
- **Atomic stroops:** Custom `EURC` SAC and Native `XLM` SAC are passed as explicit atomic stroops (`7` decimals) on `x402 v2`, whereas `@stellar/mpp` expects decimal strings (e.g. `"0.05"`).
- **CAP-84 `W...` addresses:** `StrKey.decodeMuxedContract` in SDK `17.5.0` returns a `Uint8Array`; wrap with `Buffer.from(...)` before calling `.readBigUInt64BE(0)`.
