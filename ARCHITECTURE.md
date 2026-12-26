# Tollrail Architecture

Tollrail is a dual-protocol (**`x402 v2`** + **`MPP`**) multi-asset payment gateway, drop-in reverse proxy, MCP v2 tool server, and live Soroban `getEvents` clearinghouse built for **Stellar Testnet (Protocol 30 "Bell")**.

## 1. Dual-Protocol HTTP `402` Wire Format

Every protected route (`/api/v1/*` and `/proxy/*`) simultaneously advertises **both** major machine-payment protocols on unpaid `GET` requests:

```http
HTTP/1.1 402 Payment Required
PAYMENT-REQUIRED: <base64 x402 v2 payload with accepts[] for EURC SAC, XLM SAC, optional USDC SAC>
WWW-Authenticate: Payment id="...", realm="...", method="stellar", intent="charge", request="<base64url>"
Content-Type: application/json; charset=utf-8
Cache-Control: no-store
```

- **Protocol selection:** Clients may pass `X-Tollrail-Mpp-Mode: pull|push` (or `?mppMode=`) and `X-Tollrail-Mpp-Asset: EURC|XLM` (or `?mppAsset=`) on the initial `402` probe. Unsupported `MPP` assets return a crisp `HTTP 400` listing `supportedAssets`.
- **Symmetric retry routing:**
  - `PAYMENT-SIGNATURE: <base64>` → verified & settled via the **x402 v2 Facilitator** (`@x402/stellar/exact/facilitator`, `areFeesSponsored: true`), returning `PAYMENT-RESPONSE`.
  - `Authorization: Payment <token>` → parsed safely via `extractMppCredentialInfo()`, routed to the matching asset's **`@stellar/mpp/charge/server`** instance (`EURC` SAC, `XLM` SAC, or optional `USDC` SAC), and settled in either gas-sponsored `pull` mode or client-broadcast `push` mode, returning `Payment-Receipt`.

## 2. Protocol 30 "Bell" Dual-SDK Isolation (`mpp-runtime/`)

A real ecosystem constraint exists when combining `@x402/stellar@2.35.0` and `@stellar/mpp@0.7.1` in one Node.js process:

| Package | Required `@stellar/stellar-sdk` | Reason |
|---|---|---|
| `@x402/stellar@2.35.0` | `^17.4.0` (installed: `17.5.0`) | Uses `js-xdr` v5 property access (e.g. `ContractDataDurability.persistent` object) |
| `@stellar/mpp@0.7.1` | v15/v16 `js-xdr` v4 API | Calls `.switch()` methods removed in SDK `17.x`; also uses `mppx@0.6.29` (which imports `viem`) |
| `@stellar/stellar-sdk@15.1.0` | *(rejected)* | Fails on Protocol 30 `getLatestLedger()` (`XDR Read Error: unknown StellarValueType member for value 3`) |

**Solution:** Root `package.json` runs `@x402/stellar@2.35.0` with `@stellar/stellar-sdk@17.5.0`, while `postinstall` automatically provisions `mpp-runtime/` with `@stellar/mpp@0.7.1`, `mppx@0.6.29`, `viem@^2.58.15`, and **`@stellar/stellar-sdk@16.4.1`** (which preserves `js-xdr` v4 compatibility **and** decodes Protocol 30 ledgers natively). `src/mpp_bridge.js` loads the isolated ESM modules via `pathToFileURL()` with zero monkeypatching.

## 3. Safety & State Machine (Pre-Settlement Protection)

Every paid request traverses 4 sequential guards before any on-chain settlement is attempted:

```text
Incoming request with credential / Idempotency-Key
  1. Idempotency & Replay Guard (src/idempotency.js)
       • Exact (method, path, Idempotency-Key, credential) match ──► 200 cached (X-Tollrail-Idempotent-Replay: true, $0 extra charge)
       • Same credential on DIFFERENT route/key ───────────────────► 409 REPLAY_DETECTED (blockedReplays++)
       • Same Idempotency-Key with DIFFERENT credential ───────────► 409 IDEMPOTENCY_KEY_CONFLICT (keyConflicts++)
  2. Credential Shape & Asset Allowlist Check
       • Malformed PAYMENT-SIGNATURE or Authorization: Payment ────► 400 / 402 (charged: false)
       • Unlisted asset contract (not EURC / XLM / enabled USDC) ──► rejected (charged: false)
  3. Upstream / Data Fulfillment FIRST (src/proxy.js + src/stellar_client.js)
       • Reverse proxy enforces SSRF host allowlist & http/https only
       • If upstream returns 5xx or fails ─────────────────────────► 502 { charged: false } (buyer NEVER billed)
  4. On-Chain Settlement + Persistent Replay Store
       • x402 Facilitator: durable digest store (data/replay.json) + Soroban RPC preflight retry
       • MPP Gateway: shared atomic file-backed Store (data/mpp-replay.json)
       • Unified JSONL clearinghouse record (data/settlements.jsonl)
```

## 4. Live Soroban RPC `getEvents` SAC Reconciliation

`src/onchain_indexer.js` queries public Soroban Testnet RPC `getEvents` with `xdrFormat: "json"` and topic filter `AAAADwAAAAh0cmFuc2Zlcg==` (ScVal symbol `"transfer"`):

- Scans all transfers on our deployed `EURC` SAC plus merchant-bound transfers on Native `XLM` SAC (clamped automatically to `oldestLedger` from `getHealth`).
- Normalizes both flat `{ i128 }` payloads and muxed map payloads (`{ map: [{ key: { symbol: "amount" }, val: { i128 } }, { key: { symbol: "to_muxed_id" }, ... }] }`) as well as defensive `hi`/`lo` split objects.
- Cross-references every on-chain event `txHash` against `data/settlements.jsonl` and exposes live metrics via `GET /api/index/onchain?lookback=1500` and `GET /api/index/protocol-breakdown`.

## 5. CAP-84 `W...` Muxed Contract Decoding

Protocol 30 supports CAP-84 muxed contract addresses (`W...`). In `@stellar/stellar-sdk@17.5.0`, `StrKey.decodeMuxedContract(address)` returns a raw `Uint8Array` (32-byte contract hash + 8-byte big-endian `u64` muxed ID). `src/stellar_client.js` wraps the slice with `Buffer.from(...)` to safely read the `64-bit` muxed ID and encode the underlying `C...` contract ID, powering both `/api/v1/account/:address/forensics` and the free MCP tool `tollrail_decode_address`.

## 6. MCP v2 Stdio Transport (`src/mcp_server.js`)

Built on `@modelcontextprotocol/server@2.6.0` (`serveStdio(() => createTollrailMcpServer(opts))`) with `zod@4.6.7` input validation. All diagnostic messages write exclusively to `stderr` (`console.error`), preserving clean newline-delimited JSON-RPC frames on `stdout`. Tools delegate directly to the same spend-cap (`--max-spend`, daily budget) and host-allowlist engine used by `bin/tollrail-pay.js`.

## 7. Zero-Rust `@stellar/mpp/channel` Streaming Payment Channels (`src/channel.js`)

Instead of compiling Rust locally, `src/channel.js` instantiates the live Testnet one-way channel WASM (`f9b7fdf860ce427097226f45f72b336763ca55d46c967076a94eb9682d8c484b`) directly via `Operation.createCustomContract` with constructor `(token, from, commitment_key, to, amount, refund_waiting_period)`.

- **Off-chain metered chunks (`GET /api/v1/stream/ledgers`):** Each `voucher` credential signs a cumulative stroops commitment verified against `prepare_commitment` simulation (zero on-chain tx fee per chunk).
- **Atomic CAS Store:** `createPersistentMppStore.update()` implements `mppx`'s `{ op: 'set'|'delete'|'noop', result }` contract so challenge replay protection and monotonicity checks stay linearizable.
- **Single-TX settlement:** On `action: 'close'`, the merchant (`to`) signs `close(amount, sig)` (satisfying `to.require_auth()`), receives the final cumulative balance, and refunds unspent collateral to the funder.

## 8. RFC 9457 Problem Details & Fail-Closed Wallet Guard

- **Errors (`sendProblemJson`):** All gateway/facilitator/proxy error responses (`400`, `402`, `403`, `404`, `409`, `429`, `500`, `502`) return `Content-Type: application/problem+json` with `type`, `title`, `status`, `detail`, and `instance` (preserving backwards-compatible `error` / `charged` fields and `402` dual headers).
- **Wallet Guard (`src/wallet_guard.js`):** Invoked prior to every client signing step (CLI, `stellar pay`, MCP v2, Playground). Blocks `stellar:pubnet` unless explicitly allowed (`--allow-mainnet` / `TOLLRAIL_ALLOW_MAINNET=1`), enforces asset/recipient/amount/expiration checks, and rejects unexpected nested Soroban `subInvocations`. Verified deterministically by **`npm run conformance`** (`12 / 12` safety vectors).

