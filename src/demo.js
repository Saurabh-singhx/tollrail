// One-command judge demo for Tollrail:
// 1. Ensures Testnet bootstrap is complete ($0 upfront via Friendbot).
// 2. Starts x402 v2 Facilitator (:4021) + Dual-Protocol API/Proxy/Dashboard (:4020).
// 3. Executes 3 live Stellar Testnet settlements:
//      [1/3] x402 v2 gasless EURC SAC
//      [2/3] x402 v2 gasless Native XLM SAC
//      [3/3] MPP (@stellar/mpp) fee-sponsored Pull payment
// 4. Verifies all 3 tx hashes live on Stellar Testnet RPC / Horizon.

import { runBootstrap } from './bootstrap.js';
import { createFacilitatorApp } from './facilitator.js';
import { createApiApp } from './server.js';
import { payEndpoint } from './cli.js';
import { API_PORT, FACILITATOR_PORT, buildPublicAssetRegistry } from './config.js';
import { indexOnChainTransfers } from './onchain_indexer.js';
import { verifyTransactionOnChain } from './stellar_client.js';

function listenAsync(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
}

function closeAsync(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function main() {
  const keepAlive = process.argv.includes('--keep-alive');
  const skipPayments = process.argv.includes('--no-payments');

  console.log('=== Tollrail Demo (Dual-Protocol x402 v2 + MPP · Stellar Testnet Protocol 30) ===');
  const wallets = await runBootstrap();

  const facApp = createFacilitatorApp({ wallets });
  await listenAsync(facApp.server, FACILITATOR_PORT);
  const facUrl = `http://127.0.0.1:${FACILITATOR_PORT}`;
  console.log(`Facilitator: ${facUrl} (fee sponsor: ${wallets.accounts.facilitator.publicKey})`);

  const apiApp = await createApiApp({ wallets, facilitatorUrl: facUrl });
  await listenAsync(apiApp.server, API_PORT);
  const apiUrl = `http://127.0.0.1:${API_PORT}`;
  console.log(`API / Proxy: ${apiUrl}`);
  console.log(`EURC SAC:    ${wallets.assets.EURC.contractId}`);
  console.log(`XLM SAC:     ${wallets.assets.XLM.contractId}`);

  if (!skipPayments) {
    console.log('\n[1/3] x402 v2 (EURC SAC, gasless buyer) -> GET /api/v1/network/fees');
    const p1 = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
      protocol: 'x402',
      asset: 'EURC',
      maxSpend: '0.50',
      allowHosts: ['127.0.0.1'],
      wallets,
    });
    const c1 = await verifyTransactionOnChain(p1.txHash);
    console.log(`  PAID ${p1.amountDecimal} EURC | confirmed=${c1.confirmed} | ledger=${c1.ledger} | fee=${c1.feeChargedStroops} str`);
    console.log(`  Explorer: ${p1.explorerUrl}`);

    console.log('\n[2/3] x402 v2 (Native XLM SAC, gasless buyer) -> GET /api/v1/asset/<EURC_SAC>/inspect');
    const p2 = await payEndpoint(`${apiUrl}/api/v1/asset/${wallets.assets.EURC.contractId}/inspect`, {
      protocol: 'x402',
      asset: 'XLM',
      maxSpend: '0.50',
      allowHosts: ['127.0.0.1'],
      wallets,
    });
    const c2 = await verifyTransactionOnChain(p2.txHash);
    console.log(`  PAID ${p2.amountDecimal} XLM  | confirmed=${c2.confirmed} | ledger=${c2.ledger} | fee=${c2.feeChargedStroops} str | SAC=${p2.data?.isStellarAssetContract}`);
    console.log(`  Explorer: ${p2.explorerUrl}`);

    console.log('\n[3/3] MPP @stellar/mpp (Sponsored Pull, gasless buyer) -> GET /api/v1/network/fees');
    const p3 = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
      protocol: 'mpp-pull',
      asset: 'XLM',
      maxSpend: '0.50',
      allowHosts: ['127.0.0.1'],
      wallets,
    });
    const c3 = await verifyTransactionOnChain(p3.txHash);
    console.log(`  PAID ${p3.amountDecimal} XLM  | confirmed=${c3.confirmed} | ledger=${c3.ledger} | fee=${c3.feeChargedStroops} str`);
    console.log(`  Explorer: ${p3.explorerUrl}`);

    console.log('\n[Index] Reconciling live Soroban getEvents SAC transfers...');
    const onChain = await indexOnChainTransfers({
      assetRegistry: buildPublicAssetRegistry(wallets),
      merchantAddress: wallets.accounts.merchant.publicKey,
      lookback: 500,
      limit: 50,
    });
    console.log(
      `  On-chain events=${onChain.onChainCount} | matchedTollrail=${onChain.matchedTollrailCount} | EURC=${onChain.eurcTransfers} | XLM=${onChain.xlmTransfers}`,
    );
  }

  console.log(`\nDashboard: ${apiUrl}/`);
  if (keepAlive) {
    console.log('Running in --keep-alive mode. Press Ctrl+C to stop.');
    const stop = async () => {
      await closeAsync(apiApp.server);
      await closeAsync(facApp.server);
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  await closeAsync(apiApp.server);
  await closeAsync(facApp.server);
  console.log('Demo complete.');
}

main().catch((err) => {
  console.error('Demo failed:', err.message);
  process.exitCode = 1;
});
