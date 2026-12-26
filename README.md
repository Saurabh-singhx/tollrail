# Tollrail

Tollrail is a dual-protocol (**`x402 v2`** + **`MPP Charge`** + **`MPP Streaming Channel`**) multi-asset payment gateway, drop-in reverse proxy, Stellar CLI plugin (`stellar pay`), MCP v2 tool server, and live Soroban `getEvents` clearinghouse for **Stellar Protocol 30 ("Bell")**. It lets AI agents and developers pay per HTTP API call — or stream metered chunks via off-chain Ed25519 payment-channel commitments settled once on-chain — with zero buyer gas fees (sponsored), fail-closed wallet safety guards, RFC 9457 error responses, and zero backend changes for proxied APIs.

> **MIT License** · Pure Node.js `>= 22.12.0` ES Modules · Zero Docker · Zero Rust compilation · `$0` upfront via Testnet Friendbot  
> **Live Public Verifier (GitHub Pages):** `https://saurabh-singhx.github.io/tollrail/` (`docs/index.html`) · **Deep Dive:** [ARCHITECTURE.md](./ARCHITECTURE.md)

## Feature Matrix

| Capability | Details |
|---|---|
| **`x402 v2` (`@x402/stellar`)** | Gas-sponsored (`areFeesSponsored: true`), multi-asset (`EURC` SAC, Native `XLM` SAC, optional `USDC` SAC), self-hosted or external OpenZeppelin Relayer (`FACILITATOR_URL`) |
| **`MPP Charge` (`@stellar/mpp`)** | Symmetric gas-sponsored `pull` mode in **both `EURC` SAC and `XLM` SAC** plus self-broadcast `push` mode |
| **`MPP Channel` (`@stellar/mpp/channel`)** | **Zero-Rust** streaming payment channels (`GET /api/v1/stream/ledgers`): deploy on-chain, stream **off-chain cumulative Ed25519 vouchers** (`0` tx fee per chunk), settle & auto-refund in 1 `close()` TX |
| **Stellar CLI Plugin (`stellar pay`)** | `bin/stellar-pay.js` registered in `package.json` `"bin"` (`npm link` → `stellar plugin ls`; GitHub topic: `stellar-cli-plugin`) |
| **MCP v2 Server (`npm run mcp`)** | `@modelcontextprotocol/server@2.6.0` + `zod@4.6.7`, 5 tools over strict `stderr`-only stdio transport |
| **RFC 9457 Errors & Wallet Guard** | `application/problem+json` errors (`type`, `title`, `status`, `detail`, `instance`) + fail-closed `src/wallet_guard.js` (blocks Mainnet by default, checks asset/recipient/amount/ledger/nested sub-invocations) |
| **Reverse Proxy & `getEvents` Indexer** | Drop-in `/proxy/*` monetization (SSRF allowlist + `2xx` pre-settlement check) + live Soroban RPC `getEvents` (`xdrFormat: "json"`) reconciliation |
| **Protocol 30 Forensics** | Classic `G...`, muxed `M...`, and CAP-84 muxed contract **`W...`** decoding + SEP-41 asset inspector |

## How to Run

### Quick Start (3 Commands)
```bash
npm install          # Installs root + isolated mpp-runtime/ automatically via postinstall
npm run demo         # Bootstraps ephemeral wallets + EURC SAC, runs 3 live settlements + getEvents reconciliation
npm start            # Starts Dashboard & Live Testnet Playground at http://127.0.0.1:4020/
```

### Verification & Conformance Suite
```bash
npm run conformance   # 12/12 fail-closed wallet-guard, auth-entry, idempotency & replay safety vectors ($0 spend)
npm run verify:proofs # Independently verifies 14/14 contracts, channels & TX hashes on public Horizon & Soroban RPC
npm test              # 44 unit, adversarial, plugin, RFC 9457, MCP v2, MPP channel, getEvents & live Testnet E2E tests
npm run mcp           # Starts official MCP v2 stdio server (5 Zod-validated tools)
```

### Stellar CLI Plugin (`stellar pay`)
```bash
npm link
stellar plugin ls
stellar pay http://127.0.0.1:4020/api/v1/network/fees --dry-run
stellar pay http://127.0.0.1:4020/api/v1/network/fees --protocol mpp-pull --asset EURC --max-spend 0.50
```
*(Mainnet `stellar:pubnet` is blocked fail-closed unless `--allow-mainnet` or `TOLLRAIL_ALLOW_MAINNET=1` is set.)*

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

## Verified On-Chain Testnet Proofs (`14 / 14`)

Reproduce independently via **`npm run verify:proofs`** (reads [TESTNET_PROOFS.json](./TESTNET_PROOFS.json), zero local secrets) or live in your browser on the **GitHub Pages Verifier** (`docs/index.html`).

- **Network:** Stellar Testnet (`stellar:testnet`, Protocol `30` "Bell")
- **`EURC` SAC:** [`CDP4X4PMOLNG4PFFWZNAK7T4RNLBC6TEPLWJJWLZJAP3O352KXY6JRBC`](https://stellar.expert/explorer/testnet/contract/CDP4X4PMOLNG4PFFWZNAK7T4RNLBC6TEPLWJJWLZJAP3O352KXY6JRBC) (deploy: [`673d0064…c7eac0`](https://stellar.expert/explorer/testnet/tx/673d0064f181bd79cf3e14bf65287de6edf9fd4a55c6a6acd136e547d1c7eac0))
- **Native `XLM` SAC:** [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC)
- **`MPP` Streaming Channel (`XLM`):** [`CB4XSFJBJQYKC2GWTNRMXTCR7GEGAKG7PWSBO56JYPPN33ZSGDERZKWB`](https://stellar.expert/explorer/testnet/contract/CB4XSFJBJQYKC2GWTNRMXTCR7GEGAKG7PWSBO56JYPPN33ZSGDERZKWB) (open: [`54fc53bd…82d6d5`](https://stellar.expert/explorer/testnet/tx/54fc53bd8f5971764847e3e9f51cb678cdf1db7f82eccb6cb4eb754a1382d6d5), close: [`73f0e71d…fecfb4`](https://stellar.expert/explorer/testnet/tx/73f0e71df21944d29868e649cbee47f56701272e909c3e7aab3c02ae44fecfb4))

| Flow | Protocol | Asset & Amount | Ledger | Fee (stroops) | Verified Testnet TX |
|---|---|---|---:|---:|---|
| **`x402_eurc`** | `x402-v2` | `0.01 EURC` | `6456129` | `11,598` | [`784dbdb3…d7e2fc`](https://stellar.expert/explorer/testnet/tx/784dbdb301d53d1f272ee50798bfe28a92f7d4c3a27f39b66a3c21b3b2d7e2fc) |
| **`x402_xlm`** | `x402-v2` | `0.10 XLM` | `6456131` | `10,394` | [`52c18a91…6f6f11`](https://stellar.expert/explorer/testnet/tx/52c18a91f26a0e51b82e52fe0caa90690c3d2a9bbc4a16877f71eaee036f6f11) |
| **`mpp_pull_xlm`** | `mpp-pull` | `0.05 XLM` | `6456133` | `10,393` | [`d14959c2…c79da9`](https://stellar.expert/explorer/testnet/tx/d14959c2ae02f1b4a19767cedc7f1ec7c1ca86fa073523978a19c1398cc79da9) |
| **`mpp_pull_eurc`** | `mpp-pull` | `0.01 EURC` | `6456147` | `11,597` | [`d3f17556…4dbd8e`](https://stellar.expert/explorer/testnet/tx/d3f1755639df4988afde4ada74bbf605c69a7c41969b541689aecb149e4dbd8e) |
| **`mpp_push_xlm`** | `mpp-push` | `0.10 XLM` | `6456135` | `6,942` | [`8b5f3eeb…ed0b51`](https://stellar.expert/explorer/testnet/tx/8b5f3eebf4df5f0d7e0a55244d46bd5b04bad88cf7904a54e69e28c4a2ed0b51) |
| **`reverse_proxy_eurc`** | `x402-v2` | `0.01 EURC` | `6456138` | `11,598` | [`ccd43ca2…82caef`](https://stellar.expert/explorer/testnet/tx/ccd43ca2ebe47f452d3f09b48459acd914509523168122cb4816b1209c82caef) |
| **`mcp_v2_eurc`** | `x402-v2` | `0.01 EURC` | `6456142` | `11,598` | [`ef71362b…958c78`](https://stellar.expert/explorer/testnet/tx/ef71362bf24ac0107f0648e01a0dd52e3cc54ab96fde50740e87f7cd3d958c78) |
| **`playground_xlm`** | `x402-v2` | `0.05 XLM` | `6456145` | `10,394` | [`de7e0375…036e63`](https://stellar.expert/explorer/testnet/tx/de7e03752c5c6a76ea36f758c6926643e30ade5e2d1442838bd1c5ba3f036e63) |

## Honest Scope & Limitations

- **Testnet-only hackathon prototype:** All wallets are ephemeral Friendbot-funded Testnet accounts stored locally in `.tollrail-local/wallets.json` (`chmod 600`, `.gitignore`d). No mainnet TVL, paying customers, or production custody is claimed.
- **Unaudited software:** Not security-audited for mainnet funds. Replace the built-in facilitator with HSM-backed signing or OpenZeppelin Relayer (`FACILITATOR_URL` + `FACILITATOR_API_KEY`) before production use.
- **Dual-SDK isolation (`mpp-runtime/`):** `@x402/stellar@2.35.0` requires `@stellar/stellar-sdk@^17.4.0`, whereas `@stellar/mpp@0.7.1` requires v15/v16 `js-xdr` v4 APIs (`15.1.0` crashes on Protocol 30 `getLatestLedger()`). `postinstall` automatically provisions `mpp-runtime/` with `@stellar/stellar-sdk@16.4.1`.
- **Zero-Rust Channel WASM note:** `src/channel.js` instantiates the live Testnet one-way channel WASM (`f9b7fdf860ce427097226f45f72b336763ca55d46c967076a94eb9682d8c484b`, live until ledger `6,917,673`) via `Operation.createCustomContract`. The merchant (`to`) signs `close()` because the contract enforces `to.require_auth()`.
