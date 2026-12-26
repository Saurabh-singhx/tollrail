# Tollrail

Tollrail is a dual-protocol (**`x402 v2`** + **`MPP`**) multi-asset payment gateway, drop-in reverse proxy, MCP v2 tool server, and live Soroban `getEvents` clearinghouse for **Stellar Protocol 30 ("Bell")**. It lets AI agents and developers pay per HTTP API call on Stellar Testnet with zero buyer gas fees (sponsored), symmetric `EURC` SAC and Native `XLM` SAC support, strict replay/idempotency protection, and zero backend changes required for proxied APIs.

> **MIT License** · Pure Node.js `>= 22.12.0` ES Modules · Zero Docker · Zero Rust compilation · `$0` upfront via Testnet Friendbot · See [ARCHITECTURE.md](./ARCHITECTURE.md) for deep-dive internals.

## Architecture

```text
  Buyer Agent / CLI / MCP v2 Client (Claude Desktop, Cursor, Antigravity)
     │ 1. GET /api/v1/... or /proxy/<route>/...
     ▼
  Tollrail Dual-Protocol Gateway (src/server.js + src/proxy.js)
     │ 2. HTTP 402 returning BOTH:
     │      • PAYMENT-REQUIRED       (x402 v2: EURC SAC | XLM SAC | optional USDC SAC)
     │      • WWW-Authenticate: Payment (@stellar/mpp: EURC SAC | XLM SAC · pull | push)
     │ 3. Pre-settlement guards: Idempotency-Key (409 conflict), Replay (409),
     │    SSRF host allowlist, upstream 2xx check (5xx = charged: false)
     ├── PAYMENT-SIGNATURE ──────► x402 v2 Facilitator (src/facilitator.js · gasless)
     └── Authorization: Payment ─► @stellar/mpp Charge Gateways (pull sponsored | push hash)
                                          │
                                          ▼
                            Stellar Testnet (Protocol 30 "Bell")
                                          │
                                          ▼
              Soroban RPC getEvents Indexer (src/onchain_indexer.js) + Ledger
              Interactive Dashboard & Playground (public/index.html · GET /)
```

## Feature Matrix

| Capability | Details |
|---|---|
| **`x402 v2` (`@x402/stellar`)** | Gas-sponsored (`areFeesSponsored: true`), multi-asset (`EURC` SAC, Native `XLM` SAC, optional `USDC` SAC), self-hosted or external OpenZeppelin Relayer via `FACILITATOR_URL` |
| **`MPP Pull` (`@stellar/mpp`)** | Symmetric gas-sponsored pull mode in **both `EURC` SAC and `XLM` SAC** (`X-Tollrail-Mpp-Asset: EURC\|XLM`) |
| **`MPP Push` (`@stellar/mpp`)** | Self-broadcast client hash verification (`allowUnsignedPush: true`) |
| **Reverse Proxy (`src/proxy.js`)** | Drop-in monetization under `/proxy/*` with SSRF allowlist & pre-settlement `2xx` upstream check |
| **MCP v2 Server (`npm run mcp`)** | `@modelcontextprotocol/server@2.6.0` + `zod@4.6.7`, 5 tools over strict `stderr`-only stdio transport |
| **Soroban `getEvents` Indexer** | Live `xdrFormat: "json"` SAC transfer scanner reconciling on-chain events against local settlements |
| **Protocol 30 Forensics** | Classic `G...`, muxed `M...`, and CAP-84 muxed contract **`W...`** decoding + SEP-41 asset inspector |
| **Safety Controls** | Cross-route `Idempotency-Key` (`409`), replay guard (`409`), malformed header rejection (`400`/`402`), `--max-spend`, daily budget, `--allow-host`, Playground `20 req/min` limiter |

## How to Run

### Prerequisites
- Node.js `>= 22.12.0` (tested on `v24.24.0`)
- Internet access to Stellar Testnet (`friendbot.stellar.org`, `soroban-testnet.stellar.org`, `horizon-testnet.stellar.org`)

### Quick Start (3 Commands)
```bash
npm install          # Installs root + isolated mpp-runtime/ automatically via postinstall
npm run demo         # Bootstraps ephemeral wallets + EURC SAC, runs 3 live settlements + getEvents reconciliation
npm start            # Starts Dashboard & Live Testnet Playground at http://127.0.0.1:4020/
```

### Verification & Tooling
```bash
npm test             # Runs 40 unit, adversarial, security, MCP v2, getEvents & live Testnet E2E tests
npm run verify:proofs # Independently verifies TESTNET_PROOFS.json on public Horizon & Soroban RPC (zero secrets)
npm run mcp          # Starts official MCP v2 stdio server (5 Zod-validated tools)
npm run proxy -- --config tollrail.routes.example.json  # Standalone drop-in reverse proxy
```

### CLI Checkout Examples
```bash
# Inspect both x402 v2 options and MPP challenge terms without paying
npm run pay -- http://127.0.0.1:4020/api/v1/network/fees --dry-run

# Auto-negotiate (x402 EURC SAC) with idempotency key & safety caps
npm run pay -- http://127.0.0.1:4020/api/v1/network/fees \
  --protocol auto --asset EURC --max-spend 0.50 --allow-host localhost --idempotency-key call-001 --json

# Symmetric MPP sponsored pull in custom EURC SAC or Native XLM SAC
npm run pay -- http://127.0.0.1:4020/api/v1/network/fees --protocol mpp-pull --asset EURC --max-spend 0.50
npm run pay -- http://127.0.0.1:4020/api/v1/network/fees --protocol mpp-pull --asset XLM --max-spend 0.50

# MPP client-broadcast push
npm run pay -- http://127.0.0.1:4020/api/v1/network/fees --protocol mpp-push --asset XLM --max-spend 0.50
```

### MCP v2 Client Configuration (Claude Desktop / Cursor / Antigravity)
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
Exposed tools: `tollrail_inspect_402`, `tollrail_pay_and_fetch`, `tollrail_network_fees`, `tollrail_decode_address`, `tollrail_indexer_stats`.

## Verified On-Chain Testnet Proofs

Reproduce independently with **`npm run verify:proofs`** (reads [TESTNET_PROOFS.json](./TESTNET_PROOFS.json) with zero local keys).

- **Network:** Stellar Testnet (`stellar:testnet`, Protocol `30` "Bell")
- **Testnet `EURC` SAC:** [`CDP4X4PMOLNG4PFFWZNAK7T4RNLBC6TEPLWJJWLZJAP3O352KXY6JRBC`](https://stellar.expert/explorer/testnet/contract/CDP4X4PMOLNG4PFFWZNAK7T4RNLBC6TEPLWJJWLZJAP3O352KXY6JRBC) (deploy TX: [`673d0064…c7eac0`](https://stellar.expert/explorer/testnet/tx/673d0064f181bd79cf3e14bf65287de6edf9fd4a55c6a6acd136e547d1c7eac0))
- **Native `XLM` SAC:** [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC)

| Flow | Protocol | Asset & Amount | Ledger | Fee (stroops) | Verified Testnet TX |
|---|---|---|---:|---:|---|
| **`x402_eurc`** | `x402-v2` | `0.01 EURC` | `6445968` | `11,598` | [`67e6d6ce…805909`](https://stellar.expert/explorer/testnet/tx/67e6d6ced2f6f1395a4049ee4f8236bb6c0d816b2cbf941291a8cc18a5805909) |
| **`x402_xlm`** | `x402-v2` | `0.10 XLM` | `6445970` | `10,394` | [`bc7ea4f3…e4b462`](https://stellar.expert/explorer/testnet/tx/bc7ea4f3769b41dfb449bc96887ef783111ad3a9ac77c5171cbdfbd1c2e4b462) |
| **`mpp_pull_xlm`** | `mpp-pull` | `0.05 XLM` | `6445972` | `10,393` | [`d9a9b9bc…011e7f`](https://stellar.expert/explorer/testnet/tx/d9a9b9bc03c06b480b0f6ccf9e1864dbefc3adf110a11143c643472fdb011e7f) |
| **`mpp_pull_eurc`** | `mpp-pull` | `0.01 EURC` | `6445983` | `11,597` | [`886c2e97…fe9a60`](https://stellar.expert/explorer/testnet/tx/886c2e974cfda94ca7d0920c604ccfe531c1cec4b6ba004d0ab0dd4fecfe9a60) |
| **`mpp_push_xlm`** | `mpp-push` | `0.10 XLM` | `6445973` | `6,942` | [`8909a285…7a505`](https://stellar.expert/explorer/testnet/tx/8909a2852904bab145fe2291ee727e190bb7cd8939bbfb31aa33f9f90eb7a505) |
| **`reverse_proxy_eurc`** | `x402-v2` | `0.01 EURC` | `6445975` | `11,598` | [`55885167…77a59d`](https://stellar.expert/explorer/testnet/tx/558851677d53d51e0c913525931037427a5bc22621359285702ee4d65877a59d) |
| **`mcp_v2_eurc`** | `x402-v2` | `0.01 EURC` | `6445979` | `11,598` | [`37912038…318109`](https://stellar.expert/explorer/testnet/tx/37912038dc9d43be48be016c8faabe8818ffb3447f71bc3c154d919dea318109) |
| **`playground_xlm`** | `x402-v2` | `0.05 XLM` | `6445981` | `10,394` | [`e25d361b…a8aea6`](https://stellar.expert/explorer/testnet/tx/e25d361b34db21a8c1671e5d2da22f6271b28d87436b46cc1ac340134da8aea6) |

## Honest Scope & Limitations

- **Testnet-only hackathon prototype:** All wallets are ephemeral Friendbot-funded Testnet accounts stored locally in `.tollrail-local/wallets.json` (`chmod 600`, `.gitignore`d). No mainnet TVL, real customer revenue, or production custody is claimed.
- **Unaudited software:** Not security-audited for mainnet funds. For production, replace the built-in facilitator with HSM-backed signing or OpenZeppelin Relayer (`FACILITATOR_URL` + `FACILITATOR_API_KEY`).
- **Dual-SDK isolation (`mpp-runtime/`):** `@x402/stellar@2.35.0` requires `@stellar/stellar-sdk@^17.4.0`, while `@stellar/mpp@0.7.1` requires v15/v16 `js-xdr` v4 APIs (`@stellar/stellar-sdk@15.1.0` crashes on Protocol 30 `getLatestLedger()`). `postinstall` automatically provisions `mpp-runtime/` with `@stellar/stellar-sdk@16.4.1` so both SDKs work cleanly side-by-side.
- **Playground is localhost-only:** `POST /api/playground/pay` restricts callers to loopback (`127.0.0.1`/`::1`), rate-limits to `20 req/min`, and enforces a local-route allowlist.
