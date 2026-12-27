// Official MCP v2 Server for Tollrail (`@modelcontextprotocol/server@2.6.0`).
// CRITICAL STDIO RULE: Never write logs to stdout; use console.error() exclusively.

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import {
  API_PORT,
  DEFAULT_HORIZON_URL,
  DEFAULT_RPC_URL,
  TOKEN_DECIMALS,
  buildPublicAssetRegistry,
  decimalToStroops,
  loadWallets,
} from './config.js';
import { payEndpoint } from './cli.js';
import { indexOnChainTransfers } from './onchain_indexer.js';
import { decodeStellarAddress, getAccountForensics, verifyTransactionOnChain } from './stellar_client.js';
import { readSettlements, summarizeSettlements } from './store.js';

function textResult(obj, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createTollrailMcpServer(opts = {}) {
  const defaultBaseUrl = (opts.baseUrl || process.env.TOLLRAIL_API_URL || `http://127.0.0.1:${API_PORT}`).replace(/\/+$/, '');
  const parsedAllowHosts = process.env.TOLLRAIL_ALLOW_HOSTS
    ? process.env.TOLLRAIL_ALLOW_HOSTS.split(',').map((h) => h.trim()).filter(Boolean)
    : [];
  const allowHosts = opts.allowHosts || (parsedAllowHosts.length > 0 ? parsedAllowHosts : ['localhost', '127.0.0.1']);
  const maxSpendCeiling = String(opts.maxSpendCeiling || process.env.TOLLRAIL_MCP_MAX_SPEND || '0.50');
  const dailyLimit = String(opts.dailyLimit || process.env.TOLLRAIL_MCP_DAILY_LIMIT || '5.00');
  const allowMainnet = Boolean(opts.allowMainnet) || String(process.env.TOLLRAIL_ALLOW_MAINNET || '') === '1';
  const rpcUrl = opts.rpcUrl || DEFAULT_RPC_URL;
  const horizonUrl = opts.horizonUrl || DEFAULT_HORIZON_URL;

  function enforceSpendCeiling(requestedMaxSpend) {
    const reqAtomic = BigInt(decimalToStroops(String(requestedMaxSpend), TOKEN_DECIMALS));
    const capAtomic = BigInt(decimalToStroops(maxSpendCeiling, TOKEN_DECIMALS));
    if (reqAtomic > capAtomic) {
      throw new Error(
        `MCP server policy blocked: requested maxSpend ${requestedMaxSpend} exceeds server ceiling ${maxSpendCeiling}`,
      );
    }
    return String(requestedMaxSpend);
  }

  const server = new McpServer({
    name: 'tollrail',
    version: '2.0.0',
  });

  // Tool 1: Free 402 dual-protocol inspection (never spends)
  server.registerTool(
    'tollrail_inspect_402',
    {
      title: 'Inspect HTTP 402 Dual-Protocol Terms',
      description: 'Sends an unpaid request to a URL and returns parsed x402 v2 asset options and MPP challenge terms without signing or spending.',
      inputSchema: z.object({
        url: z.string().url().describe('Target HTTP(S) URL to inspect'),
      }),
    },
    async ({ url }) => {
      try {
        const res = await payEndpoint(url, { dryRun: true, allowHosts, rpcUrl, horizonUrl });
        return textResult(res);
      } catch (err) {
        return textResult({ error: String(err?.message || err) }, true);
      }
    },
  );

  // Tool 2: Paid fetch with auto-negotiation (x402 v2 / MPP pull / MPP push)
  server.registerTool(
    'tollrail_pay_and_fetch',
    {
      title: 'Pay HTTP 402 and Fetch Resource',
      description: 'Executes a real Stellar Testnet HTTP 402 payment via Tollrail (x402 v2 or @stellar/mpp) with spend-cap, daily budget, and idempotency guards.',
      inputSchema: z.object({
        url: z.string().url().describe('Protected URL returning HTTP 402'),
        protocol: z.enum(['auto', 'x402', 'mpp-pull', 'mpp-push']).default('auto'),
        asset: z.enum(['EURC', 'XLM', 'USDC']).default('EURC'),
        maxSpend: z.string().default('0.50').describe('Per-call max spend decimal string'),
        idempotencyKey: z.string().optional().describe('Optional idempotency key for safe retries'),
      }),
    },
    async ({ url, protocol, asset, maxSpend, idempotencyKey }) => {
      try {
        const boundedMaxSpend = enforceSpendCeiling(maxSpend);
        const res = await payEndpoint(url, {
          protocol,
          asset,
          maxSpend: boundedMaxSpend,
          dailyLimit,
          allowHosts,
          allowMainnet,
          idempotencyKey: idempotencyKey || null,
          rpcUrl,
          horizonUrl,
        });
        let ledger = null;
        let feeStroops = null;
        if (res.txHash) {
          const v = await verifyTransactionOnChain(res.txHash, { rpcUrl, horizonUrl }).catch(() => null);
          ledger = v?.ledger ?? null;
          feeStroops = v?.feeChargedStroops ?? null;
        }
        return textResult({
          protocolUsed: res.protocol || null,
          paid: res.paid,
          assetCode: res.assetCode || null,
          amountDecimal: res.amountDecimal || null,
          txHash: res.txHash || null,
          explorerUrl: res.explorerUrl || null,
          ledger,
          feeStroops,
          idempotentReplay: Boolean(res.idempotentReplay),
          data: res.data,
        });
      } catch (err) {
        return textResult({ error: String(err?.message || err) }, true);
      }
    },
  );

  // Tool 3: Convenience paid call to /api/v1/network/fees
  server.registerTool(
    'tollrail_network_fees',
    {
      title: 'Fetch Live Protocol 30 Network Fees (Paid)',
      description: 'Pays Tollrail /api/v1/network/fees on Stellar Testnet and returns live Protocol 30 fee stats, ledger metrics, and recommendations.',
      inputSchema: z.object({
        protocol: z.enum(['auto', 'x402', 'mpp-pull', 'mpp-push']).default('auto'),
        asset: z.enum(['EURC', 'XLM', 'USDC']).default('EURC'),
      }),
    },
    async ({ protocol, asset }) => {
      try {
        const url = `${defaultBaseUrl}/api/v1/network/fees`;
        const res = await payEndpoint(url, {
          protocol,
          asset,
          maxSpend: maxSpendCeiling,
          dailyLimit,
          allowHosts,
          allowMainnet,
          rpcUrl,
          horizonUrl,
        });
        return textResult({
          protocolUsed: res.protocol || null,
          txHash: res.txHash || null,
          explorerUrl: res.explorerUrl || null,
          assetCode: res.assetCode || null,
          amountDecimal: res.amountDecimal || null,
          data: res.data,
        });
      } catch (err) {
        return textResult({ error: String(err?.message || err) }, true);
      }
    },
  );

  // Tool 4: Free Protocol 30 CAP-84 W-muxed / M-muxed / G-account decoder (+ optional live forensics)
  server.registerTool(
    'tollrail_decode_address',
    {
      title: 'Decode Stellar G / M / CAP-84 W Address',
      description: 'Decodes classic G-accounts, classic muxed M-accounts, and Protocol 30 CAP-84 muxed contract W-addresses, with optional live Testnet forensics.',
      inputSchema: z.object({
        address: z.string().min(10).describe('Stellar G..., M..., or CAP-84 W... address'),
        includeForensics: z.boolean().default(false).describe('Fetch live Testnet balances/contract metadata'),
      }),
    },
    async ({ address, includeForensics }) => {
      try {
        const decoded = await decodeStellarAddress(address);
        if (!includeForensics) return textResult(decoded);
        const forensics = await getAccountForensics(address, { horizonUrl, rpcUrl });
        return textResult({ decoded, forensics });
      } catch (err) {
        return textResult({ error: String(err?.message || err) }, true);
      }
    },
  );

  // Tool 5: Unified clearinghouse stats + live Soroban getEvents SAC transfer metrics
  server.registerTool(
    'tollrail_indexer_stats',
    {
      title: 'Get Tollrail Indexer & On-Chain getEvents Stats',
      description: 'Returns unified multi-protocol settlement stats plus live Soroban Testnet RPC getEvents SAC transfer reconciliation metrics.',
      inputSchema: z.object({
        lookbackLedgers: z.number().int().min(10).max(5000).default(1500),
      }),
    },
    async ({ lookbackLedgers }) => {
      try {
        const records = readSettlements();
        const summary = summarizeSettlements(records);
        let onChain = null;
        try {
          const wallets = loadWallets();
          const assetRegistry = buildPublicAssetRegistry(wallets);
          onChain = await indexOnChainTransfers({
            assetRegistry,
            merchantAddress: wallets.accounts.merchant.publicKey,
            lookback: lookbackLedgers,
            limit: 50,
            rpcUrl,
          });
        } catch (ocErr) {
          console.error('[tollrail-mcp] on-chain getEvents warning:', ocErr?.message || ocErr);
          onChain = { error: String(ocErr?.message || ocErr) };
        }
        return textResult({ summary, onChain: onChain ? { ...onChain, events: onChain.events?.slice(0, 10) } : null });
      } catch (err) {
        return textResult({ error: String(err?.message || err) }, true);
      }
    },
  );

  return server;
}

export function startMcpStdio(opts = {}) {
  console.error('[tollrail-mcp] Starting Tollrail MCP v2 server on stdio...');
  return serveStdio(() => createTollrailMcpServer(opts));
}
