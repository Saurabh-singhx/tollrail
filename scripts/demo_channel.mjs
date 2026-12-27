// Standalone zero-key @stellar/mpp/channel streaming demo for Tollrail:
// 1. Ensures ephemeral Testnet wallets are bootstrapped ($0 upfront via Friendbot).
// 2. Deploys a real one-way payment channel (wallet_guard checked, refundWaitingPeriod=100).
// 3. Streams 3 off-chain metered voucher chunks via GET /api/v1/stream/ledgers (0 on-chain fee/chunk).
// 4. Closes the channel on-chain in 1 tx (settling 0.04 XLM to merchant, refunding 0.06 XLM to buyer).

import { runBootstrap } from '../src/bootstrap.js';
import { createFacilitatorApp } from '../src/facilitator.js';
import { createApiApp } from '../src/server.js';
import { CHANNEL_WASM_HASH, deployPaymentChannel } from '../src/channel.js';
import { createMppChannelCredential } from '../src/mpp_bridge.js';
import {
  EXPERT_CONTRACT_BASE,
  EXPERT_TX_BASE,
  NATIVE_XLM_SAC,
  decimalToStroops,
} from '../src/config.js';
import { verifyTransactionOnChain } from '../src/stellar_client.js';

function listenRandom(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeAsync(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function createMemoryStore() {
  const mem = new Map();
  return {
    async get(k) { return mem.has(k) ? mem.get(k) : null; },
    async put(k, v) { mem.set(k, v); },
    async delete(k) { mem.delete(k); },
    async update(k, fn) {
      const cur = mem.has(k) ? mem.get(k) : null;
      const next = await fn(cur);
      if (next?.op === 'set') {
        mem.set(k, next.value);
        return next.result;
      }
      if (next?.op === 'noop') return next.result;
      mem.set(k, next);
      return next;
    },
  };
}

async function main() {
  const depositDecimal = '0.10';
  const chunkPriceDecimal = '0.01';
  const offChainChunks = 3;
  const finalCumulativeDecimal = '0.04';
  const refundDecimal = '0.06';

  console.log('=== Tollrail Streaming Channel Demo (@stellar/mpp/channel · Zero-Rust Testnet) ===');
  const wallets = await runBootstrap();

  const facApp = createFacilitatorApp({ wallets });
  const facPort = await listenRandom(facApp.server);
  const facUrl = `http://127.0.0.1:${facPort}`;

  const apiApp = await createApiApp({ wallets, facilitatorUrl: facUrl });
  const port = await listenRandom(apiApp.server);
  const apiUrl = `http://127.0.0.1:${port}`;
  const cliStore = createMemoryStore();

  try {
    console.log(`\n[1/3] Deploying one-way channel on Stellar Testnet (WASM: ${CHANNEL_WASM_HASH.slice(0, 12)}…)`);
    console.log(`      Deposit: ${depositDecimal} XLM | Refund waiting period: 100 ledgers (~8 min) | wallet_guard: ON`);
    const ch = await deployPaymentChannel({
      buyerSecret: wallets.accounts.buyer.secretKey,
      merchantPublicKey: wallets.accounts.merchant.publicKey,
      tokenContractId: NATIVE_XLM_SAC,
      depositDecimal,
      refundWaitingPeriod: 100,
    });
    console.log(`      Channel ID: ${ch.channelId}`);
    console.log(`      Open TX:    ${ch.deployTxHash} (ledger ${ch.ledger})`);
    console.log(`      Explorer:   ${EXPERT_CONTRACT_BASE}${ch.channelId}`);

    const streamUrl = `${apiUrl}/api/v1/stream/ledgers?channel=${ch.channelId}`;
    console.log(`\n[2/3] Streaming ${offChainChunks} off-chain metered voucher chunks (0 on-chain tx fee per chunk)`);
    for (let i = 1; i <= offChainChunks; i++) {
      const chalRes = await fetch(streamUrl);
      if (chalRes.status !== 402) {
        throw new Error(`Expected 402 challenge on chunk ${i}, got HTTP ${chalRes.status}: ${await chalRes.text()}`);
      }
      const cumDecimal = (Number(chunkPriceDecimal) * i).toFixed(2);
      const { authorization } = await createMppChannelCredential({
        wwwAuthenticate: chalRes.headers.get('www-authenticate'),
        commitmentSecret: wallets.accounts.buyer.secretKey,
        action: 'voucher',
        cumulativeAmount: decimalToStroops(cumDecimal),
        allowedChannels: [ch.channelId],
        store: cliStore,
      });
      const okRes = await fetch(streamUrl, { headers: { Authorization: authorization } });
      if (!okRes.ok) {
        throw new Error(`Chunk ${i} failed (HTTP ${okRes.status}): ${await okRes.text()}`);
      }
      const okJson = await okRes.json();
      console.log(
        `      Chunk ${i}/${offChainChunks}: cumulative=${cumDecimal} XLM | mode=${okJson.settlementMode} | ledger=${okJson.latestLedger?.sequence ?? 'n/a'} | onChainFee=0`,
      );
    }

    console.log(`\n[3/3] Closing channel on-chain (serves 4th chunk; final cumulative voucher: ${finalCumulativeDecimal} XLM)`);
    const closeChalRes = await fetch(streamUrl);
    if (closeChalRes.status !== 402) {
      throw new Error(`Expected 402 challenge for close, got HTTP ${closeChalRes.status}: ${await closeChalRes.text()}`);
    }
    const { authorization: closeAuth } = await createMppChannelCredential({
      wwwAuthenticate: closeChalRes.headers.get('www-authenticate'),
      commitmentSecret: wallets.accounts.buyer.secretKey,
      action: 'close',
      cumulativeAmount: decimalToStroops(finalCumulativeDecimal),
      allowedChannels: [ch.channelId],
      store: cliStore,
    });
    const closeRes = await fetch(streamUrl, { headers: { Authorization: closeAuth } });
    if (!closeRes.ok) {
      throw new Error(`Channel close failed (HTTP ${closeRes.status}): ${await closeRes.text()}`);
    }
    const closeJson = await closeRes.json();
    const verifiedClose = await verifyTransactionOnChain(closeJson.txHash);

    console.log('\n=== Channel Summary ===');
    console.log(`Channel Contract: ${ch.channelId}`);
    console.log(`Contract Link:    ${EXPERT_CONTRACT_BASE}${ch.channelId}`);
    console.log(`Open TX:          ${ch.deployTxHash} (ledger ${ch.ledger})`);
    console.log(`Open Link:        ${EXPERT_TX_BASE}${ch.deployTxHash}`);
    console.log(`Close TX:         ${closeJson.txHash} (ledger ${verifiedClose.ledger}, confirmed=${verifiedClose.confirmed}, fee=${verifiedClose.feeChargedStroops} str)`);
    console.log(`Close Link:       ${EXPERT_TX_BASE}${closeJson.txHash}`);
    console.log(`Settlement Split (expected): ${finalCumulativeDecimal} XLM -> Merchant | ${refundDecimal} XLM -> Buyer refund (from ${depositDecimal} XLM deposit; 3 off-chain chunks + 1 close chunk)`);
    console.log('Channel demo complete.');
  } finally {
    await closeAsync(apiApp.server);
    await closeAsync(facApp.server);
  }
}

main().catch((err) => {
  console.error('Channel demo failed:', err.message);
  process.exitCode = 1;
});
