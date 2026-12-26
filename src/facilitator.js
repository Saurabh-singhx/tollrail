// Self-hosted multi-asset Stellar x402 v2 Facilitator HTTP server for Tollrail.
// Endpoints: GET /health, GET /supported, POST /verify, POST /settle.
// Features:
// - Powered by @x402/stellar/exact/facilitator with gasless fee sponsorship (areFeesSponsored: true)
// - Explicit allowed-asset enforcement (Testnet EURC SAC + Native XLM SAC + optional Testnet USDC SAC)
// - Persistent replay protection (rejects duplicate signed auth payloads)
// - Records every verified on-chain settlement to unified data/settlements.jsonl

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { x402Facilitator } from '@x402/core/facilitator';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator';
import {
  DEFAULT_HORIZON_URL,
  DEFAULT_RPC_URL,
  FACILITATOR_PORT,
  STELLAR_TESTNET_CAIP2,
  buildPublicAssetRegistry,
  loadWallets,
  readJsonBody,
  resolveAssetCode,
  sendJson,
  sendProblemJson,
} from './config.js';
import {
  appendSettlement,
  computePayloadDigest,
  createReplayStore,
  ensureDataDir,
} from './store.js';
import { verifyTransactionOnChain } from './stellar_client.js';

export function createFacilitatorApp(opts = {}) {
  const wallets = opts.wallets || loadWallets();
  const assetRegistry = buildPublicAssetRegistry(wallets, { includeUsdc: opts.includeUsdc });
  const allowedAssets = new Set(assetRegistry.map((a) => a.contractId));
  const rpcUrl = opts.rpcUrl || DEFAULT_RPC_URL;
  const horizonUrl = opts.horizonUrl || DEFAULT_HORIZON_URL;
  const replayStore = createReplayStore(opts.replayFile);
  ensureDataDir();

  const facSigner = createEd25519Signer(wallets.accounts.facilitator.secretKey, STELLAR_TESTNET_CAIP2);
  const stellarScheme = new ExactStellarScheme([facSigner], {
    areFeesSponsored: true,
    rpcConfig: { url: rpcUrl, horizonUrl },
    maxTransactionFeeStroops: 100_000,
    inclusionFeeStroops: 100,
  });

  const facilitator = new x402Facilitator();
  facilitator.register(STELLAR_TESTNET_CAIP2, stellarScheme);

  function checkAssetAllowed(requirements) {
    const asset = requirements?.asset;
    if (!asset || !allowedAssets.has(asset)) {
      return { ok: false, reason: `Asset not allowlisted by Tollrail facilitator: ${String(asset || 'missing')}` };
    }
    return { ok: true };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;

    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'tollrail-facilitator',
          network: STELLAR_TESTNET_CAIP2,
          feeSponsorAddress: wallets.accounts.facilitator.publicKey,
          areFeesSponsored: true,
          allowedAssets: assetRegistry.map((a) => ({ code: a.code, contractId: a.contractId })),
          replayEntries: replayStore.size(),
        });
      }

      if (req.method === 'GET' && path === '/supported') {
        return sendJson(res, 200, facilitator.getSupported());
      }

      if (req.method === 'POST' && path === '/verify') {
        const body = await readJsonBody(req);
        const { paymentPayload, paymentRequirements } = body;
        const assetCheck = checkAssetAllowed(paymentRequirements);
        if (!assetCheck.ok) {
          return sendJson(res, 200, { isValid: false, invalidReason: assetCheck.reason });
        }
        const digest = computePayloadDigest(paymentPayload);
        if (replayStore.has(digest)) {
          return sendJson(res, 200, {
            isValid: false,
            invalidReason: 'replay_detected: payment payload already settled',
          });
        }
        let result = await facilitator.verify(paymentPayload, paymentRequirements);
        // Retry transient Soroban RPC preflight queue bursts (-32004) without charging or broadcasting.
        for (let attempt = 1; !result?.isValid && result?.invalidReason === 'unexpected_verify_error' && attempt <= 2; attempt++) {
          await new Promise((r) => setTimeout(r, 1200 * attempt));
          result = await facilitator.verify(paymentPayload, paymentRequirements);
        }
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && path === '/settle') {
        const t0 = Date.now();
        const body = await readJsonBody(req);
        const { paymentPayload, paymentRequirements } = body;
        const assetCheck = checkAssetAllowed(paymentRequirements);
        if (!assetCheck.ok) {
          return sendJson(res, 200, {
            success: false,
            errorReason: assetCheck.reason,
            transaction: '',
            network: paymentRequirements?.network || STELLAR_TESTNET_CAIP2,
          });
        }

        const digest = computePayloadDigest(paymentPayload);
        if (replayStore.has(digest)) {
          const prev = replayStore.get(digest);
          return sendProblemJson(res, 409, {
            title: 'Payment Replay Detected',
            instance: path,
            success: false,
            errorReason: 'replay_detected: payment payload already settled',
            error: 'REPLAY_DETECTED',
            previousTransaction: prev?.txHash ?? null,
            transaction: '',
            network: paymentRequirements?.network || STELLAR_TESTNET_CAIP2,
            charged: false,
          });
        }

        const result = await facilitator.settle(paymentPayload, paymentRequirements);
        const latencyMs = Date.now() - t0;

        if (result?.success && result?.transaction) {
          const assetContract = paymentRequirements?.asset;
          const assetCode = resolveAssetCode(assetContract, assetRegistry);

          let ledger = null;
          let feeStroops = null;
          try {
            const onChain = await verifyTransactionOnChain(result.transaction, { rpcUrl, horizonUrl });
            ledger = onChain.ledger;
            feeStroops = onChain.feeChargedStroops;
          } catch {
            // Non-fatal; indexer record preserves verified tx hash.
          }

          replayStore.record(digest, { txHash: result.transaction, assetCode });
          appendSettlement(
            {
              protocol: 'x402-v2',
              txHash: result.transaction,
              network: result.network || STELLAR_TESTNET_CAIP2,
              ledger,
              assetCode,
              assetContract,
              amountStroops: paymentRequirements?.amount ?? '0',
              feeStroops,
              payer: result.payer || null,
              payee: paymentRequirements?.payTo || wallets.accounts.merchant.publicKey,
              route: paymentPayload?.resource?.url || paymentRequirements?.extra?.endpoint || null,
              latencyMs,
            },
            opts.settlementsFile,
          );
        }

        return sendJson(res, 200, result);
      }

      return sendProblemJson(res, 404, { error: 'Not found', instance: path });
    } catch (err) {
      return sendProblemJson(res, 500, {
        error: String(err?.message || err),
        instance: path,
        service: 'tollrail-facilitator',
        charged: false,
      });
    }
  });

  return { server, facilitator, assetRegistry, replayStore };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server } = createFacilitatorApp();
  server.listen(FACILITATOR_PORT, '127.0.0.1', () => {
    console.log(`Tollrail Facilitator listening on http://127.0.0.1:${FACILITATOR_PORT}`);
  });
}
