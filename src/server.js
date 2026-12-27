// Dual-Protocol (x402 v2 + MPP) Multi-Asset Stellar Payment Gateway, Reverse Proxy & Dashboard.
// Unpaid requests return HTTP 402 with BOTH:
//   - PAYMENT-REQUIRED header (x402 v2 multi-asset accepts[]: EURC SAC + XLM SAC + optional USDC SAC)
//   - WWW-Authenticate: Payment ... challenge (real @stellar/mpp/charge/server, sponsored pull or push)
// Paid retries auto-route by header:
//   - PAYMENT-SIGNATURE -> x402 v2 Facilitator (@x402/stellar/exact/facilitator) -> PAYMENT-RESPONSE
//   - Authorization: Payment -> @stellar/mpp/charge/server -> Payment-Receipt
// Idempotency-Key + credential replay protection blocks double-charges and cross-request replays (409).

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StrKey } from '@stellar/stellar-sdk';
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer } from '@x402/core/server';
import { ExactStellarScheme } from '@x402/stellar/exact/server';
import {
  API_PORT,
  DEFAULT_HORIZON_URL,
  DEFAULT_PROXY_CONFIG,
  DEFAULT_RPC_URL,
  ENABLE_USDC_TESTNET,
  ENDPOINT_PRICES,
  FACILITATOR_API_KEY,
  FACILITATOR_URL,
  IDEMPOTENCY_FILE,
  MPP_REPLAY_FILE,
  PROJECT_ROOT,
  SETTLEMENTS_FILE,
  STELLAR_TESTNET_CAIP2,
  buildPublicAssetRegistry,
  decimalToStroops,
  loadWallets,
  readJsonBody,
  sendJson,
  sendProblemJson,
} from './config.js';
import { payEndpoint } from './cli.js';
import { CHANNEL_WASM_HASH, verifyChannelContractOnChain } from './channel.js';
import { createIdempotencyStore } from './idempotency.js';
import { createMppChannelGateway, createMppGateway, createPersistentMppStore, decodeMppReceipt, extractMppCredentialInfo } from './mpp_bridge.js';
import { indexOnChainTransfers } from './onchain_indexer.js';
import { forwardToUpstream, loadProxyConfig, matchProxyRoute } from './proxy.js';
import { appendSettlement, readSettlements, summarizeSettlements } from './store.js';
import {
  getAccountForensics,
  getNetworkFees,
  inspectAssetContract,
  verifyTransactionOnChain,
} from './stellar_client.js';

const PUBLIC_DIR = join(PROJECT_ROOT, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function buildAcceptsOptions(routeKey, pricing, payTo, assetRegistry) {
  if (!pricing) return [];
  const accepts = [];
  for (const asset of assetRegistry) {
    const decimalPrice = pricing[asset.code];
    if (!decimalPrice) continue;
    accepts.push({
      scheme: 'exact',
      payTo,
      network: STELLAR_TESTNET_CAIP2,
      price: {
        amount: decimalToStroops(decimalPrice, asset.decimals),
        asset: asset.contractId,
        extra: {
          assetCode: asset.code,
          decimals: asset.decimals,
          displayAmount: `${decimalPrice} ${asset.code}`,
          endpoint: routeKey,
        },
      },
    });
  }
  return accepts;
}

function makeNodeAdapter(req, urlObj) {
  return {
    getHeader: (name) => {
      const val = req.headers[name.toLowerCase()];
      return Array.isArray(val) ? val[0] : val;
    },
    getMethod: () => req.method || 'GET',
    getPath: () => urlObj.pathname,
    getUrl: () => urlObj.toString(),
    getAcceptHeader: () => String(req.headers.accept || '*/*'),
    getUserAgent: () => String(req.headers['user-agent'] || ''),
    getQueryParams: () => Object.fromEntries(urlObj.searchParams.entries()),
    getQueryParam: (name) => urlObj.searchParams.get(name) ?? undefined,
  };
}

function serveStaticFile(res, reqPath) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const fullPath = normalize(join(PUBLIC_DIR, rel));
  if (!fullPath.startsWith(PUBLIC_DIR) || !existsSync(fullPath)) return false;
  const ext = extname(fullPath);
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  res.end(readFileSync(fullPath));
  return true;
}

export async function createApiApp(opts = {}) {
  const wallets = opts.wallets || loadWallets();
  const assetRegistry = buildPublicAssetRegistry(wallets, {
    includeUsdc: opts.includeUsdc ?? ENABLE_USDC_TESTNET,
  });
  const facilitatorUrl = (opts.facilitatorUrl || FACILITATOR_URL).replace(/\/+$/, '');
  const facilitatorApiKey = opts.facilitatorApiKey ?? FACILITATOR_API_KEY;
  const rpcUrl = opts.rpcUrl || DEFAULT_RPC_URL;
  const horizonUrl = opts.horizonUrl || DEFAULT_HORIZON_URL;
  const settlementsFile = opts.settlementsFile || SETTLEMENTS_FILE;
  const idempotencyStore = createIdempotencyStore(opts.idempotencyFile || IDEMPOTENCY_FILE);
  const proxyConfig = opts.proxyConfig || loadProxyConfig(opts.proxyConfigPath || DEFAULT_PROXY_CONFIG);
  const merchantAddress = wallets.accounts.merchant.publicKey;
  const mppAsset = assetRegistry.find((a) => a.code === 'XLM') || assetRegistry[0];
  const sampleContractForW = (assetRegistry.find((a) => a.code === 'EURC') || mppAsset)?.contractId;
  let sampleMuxedContractW = null;
  if (sampleContractForW) {
    const idBuf = Buffer.alloc(8);
    idBuf.writeBigUInt64BE(2026n, 0);
    sampleMuxedContractW = StrKey.encodeMuxedContract(Buffer.concat([StrKey.decodeContract(sampleContractForW), idBuf]));
  }
  const playgroundRateWindow = [];
  const PLAYGROUND_LIMIT_PER_MIN = 20;

  // 1. x402 v2 Resource Server (multi-asset)
  const facilitatorClient = new HTTPFacilitatorClient({
    url: facilitatorUrl,
    ...(facilitatorApiKey
      ? {
          createAuthHeaders: async () => {
            const h = { Authorization: `Bearer ${facilitatorApiKey}` };
            return { verify: h, settle: h, supported: h };
          },
        }
      : {}),
  });
  const resourceServer = new x402ResourceServer(facilitatorClient);
  resourceServer.register(STELLAR_TESTNET_CAIP2, new ExactStellarScheme());

  const routes = {};
  for (const [routeKey, meta] of Object.entries(ENDPOINT_PRICES)) {
    routes[routeKey] = {
      accepts: buildAcceptsOptions(routeKey, meta, merchantAddress, assetRegistry),
      description: meta.description,
      mimeType: 'application/json',
    };
  }
  for (const pRoute of proxyConfig.routes || []) {
    const prefix = String(pRoute.pathPrefix || '').replace(/\/+$/, '');
    if (!prefix) continue;
    const key = `GET ${prefix}/[...path]`;
    const baseKey = `GET ${prefix}`;
    routes[baseKey] = {
      accepts: buildAcceptsOptions(baseKey, pRoute.prices, merchantAddress, assetRegistry),
      description: pRoute.description || `Tollrail proxy to ${pRoute.upstreamUrl}`,
      mimeType: 'application/json',
    };
    routes[key] = {
      accepts: buildAcceptsOptions(key, pRoute.prices, merchantAddress, assetRegistry),
      description: pRoute.description || `Tollrail proxy to ${pRoute.upstreamUrl}`,
      mimeType: 'application/json',
    };
  }

  const httpServer = new x402HTTPResourceServer(resourceServer, routes);
  await httpServer.initialize();

  // 2. MPP (@stellar/mpp) multi-asset dual-mode gateways (sponsored pull + direct push)
  const mppSharedStore = createPersistentMppStore(opts.mppReplayFile || MPP_REPLAY_FILE);
  const mppSharedSecret = process.env.MPP_CHALLENGE_SECRET || randomBytes(32).toString('hex');
  const mppGateways = new Map();
  const mppAssetByContract = new Map();
  for (const assetObj of assetRegistry) {
    const gw = await createMppGateway({
      recipient: merchantAddress,
      currency: assetObj.contractId,
      feePayerSecret: wallets.accounts.facilitator.secretKey,
      secretKey: mppSharedSecret,
      rpcUrl,
      network: STELLAR_TESTNET_CAIP2,
      store: mppSharedStore,
    });
    mppGateways.set(assetObj.code, { asset: assetObj, gateway: gw });
    mppAssetByContract.set(assetObj.contractId, assetObj);
  }
  const mppSupportedAssetCodes = [...mppGateways.keys()];
  const defaultMppAsset = mppGateways.has('XLM') ? mppGateways.get('XLM').asset : mppAsset;
  const channelGateways = new Map();

  async function getChannelGateway(channelId, commitmentPublicKey, tokenContractId) {
    const cacheKey = `${channelId}:${commitmentPublicKey}:${tokenContractId}`;
    if (channelGateways.has(cacheKey)) return channelGateways.get(cacheKey);
    const gw = await createMppChannelGateway({
      channelAddress: channelId,
      commitmentPublicKey,
      recipient: merchantAddress,
      currency: tokenContractId,
      feePayerSecret: wallets.accounts.merchant.secretKey,
      secretKey: mppSharedSecret,
      rpcUrl,
      network: STELLAR_TESTNET_CAIP2,
      store: mppSharedStore,
    });
    channelGateways.set(cacheKey, gw);
    return gw;
  }

  function getRouteMeta(path) {
    if (path === '/api/v1/network/fees') {
      return { kind: 'fees', routeKey: 'GET /api/v1/network/fees', pricing: ENDPOINT_PRICES['GET /api/v1/network/fees'] };
    }
    const acct = path.match(/^\/api\/v1\/account\/([^/]+)\/forensics$/);
    if (acct) {
      return { kind: 'account', address: decodeURIComponent(acct[1]), routeKey: 'GET /api/v1/account/[address]/forensics', pricing: ENDPOINT_PRICES['GET /api/v1/account/[address]/forensics'] };
    }
    const asset = path.match(/^\/api\/v1\/asset\/([^/]+)\/inspect$/);
    if (asset) {
      return { kind: 'asset', contractId: decodeURIComponent(asset[1]), routeKey: 'GET /api/v1/asset/[contractId]/inspect', pricing: ENDPOINT_PRICES['GET /api/v1/asset/[contractId]/inspect'] };
    }
    const proxyRoute = matchProxyRoute('GET', path, proxyConfig.routes || []);
    if (proxyRoute) {
      const prefix = String(proxyRoute.pathPrefix || '').replace(/\/+$/, '');
      const routeKey = path === prefix ? `GET ${prefix}` : `GET ${prefix}/[...path]`;
      return { kind: 'proxy', proxyRoute, routeKey, pricing: proxyRoute.prices };
    }
    return null;
  }

  async function fulfillRoute(meta, urlObj, reqHeaders) {
    if (meta.kind === 'fees') {
      return { contentType: 'application/json; charset=utf-8', body: JSON.stringify(await getNetworkFees({ rpcUrl, horizonUrl })) };
    }
    if (meta.kind === 'account') {
      return { contentType: 'application/json; charset=utf-8', body: JSON.stringify(await getAccountForensics(meta.address, { horizonUrl, rpcUrl })) };
    }
    if (meta.kind === 'asset') {
      return { contentType: 'application/json; charset=utf-8', body: JSON.stringify(await inspectAssetContract(meta.contractId, assetRegistry, { rpcUrl })) };
    }
    const proxied = await forwardToUpstream(meta.proxyRoute, urlObj, {
      allowedUpstreamHosts: proxyConfig.allowedUpstreamHosts,
      headers: reqHeaders,
    });
    return { contentType: proxied.contentType, body: proxied.bodyText, upstreamUrl: proxied.targetUrl };
  }

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || `127.0.0.1:${API_PORT}`;
    const urlObj = new URL(req.url || '/', `http://${host}`);
    const path = urlObj.pathname;

    try {
      // ---- Free public metadata & indexer endpoints ----
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'tollrail-api',
          protocols: ['x402-v2', 'mpp-charge'],
          network: STELLAR_TESTNET_CAIP2,
          facilitatorUrl,
          merchantAddress,
          feeSponsorAddress: wallets.accounts.facilitator.publicKey,
          buyerAddress: wallets.accounts.buyer.publicKey,
          sampleMuxedContractW,
          acceptedAssets: assetRegistry,
          mppAsset,
          proxyRoutesCount: (proxyConfig.routes || []).length,
        });
      }

      if (req.method === 'GET' && path === '/api/index/summary') {
        const records = readSettlements(settlementsFile);
        const summary = summarizeSettlements(records);
        return sendJson(res, 200, {
          network: STELLAR_TESTNET_CAIP2,
          protocolsSupported: ['x402-v2', 'mpp-pull', 'mpp-push'],
          facilitatorUrl,
          merchantAddress,
          feeSponsorAddress: wallets.accounts.facilitator.publicKey,
          acceptedAssets: assetRegistry,
          mppAsset,
          endpoints: ENDPOINT_PRICES,
          proxyRoutes: (proxyConfig.routes || []).map((r) => ({
            pathPrefix: r.pathPrefix,
            upstreamUrl: r.upstreamUrl,
            prices: r.prices,
            description: r.description,
          })),
          ...summary,
        });
      }

      if (req.method === 'GET' && path === '/api/index/settlements') {
        const assetFilter = (urlObj.searchParams.get('asset') || '').toUpperCase();
        const protoFilter = (urlObj.searchParams.get('protocol') || '').toLowerCase();
        const q = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
        let records = readSettlements(settlementsFile).slice().reverse();
        if (assetFilter && assetFilter !== 'ALL') {
          records = records.filter((r) => String(r.assetCode || '').toUpperCase() === assetFilter);
        }
        if (protoFilter && protoFilter !== 'all') {
          records = records.filter((r) => String(r.protocol || '').toLowerCase() === protoFilter);
        }
        if (q) {
          records = records.filter((r) =>
            `${r.txHash} ${r.route || ''} ${r.payer || ''} ${r.assetCode} ${r.protocol}`.toLowerCase().includes(q),
          );
        }
        return sendJson(res, 200, { total: records.length, items: records.slice(0, 200) });
      }

      const verifyMatch = path.match(/^\/api\/index\/verify\/([0-9a-fA-F]{64})$/);
      if (req.method === 'GET' && verifyMatch) {
        const verified = await verifyTransactionOnChain(verifyMatch[1], { rpcUrl, horizonUrl });
        return sendJson(res, 200, verified);
      }

      if (req.method === 'GET' && path === '/api/index/onchain') {
        const lookback = Number(urlObj.searchParams.get('lookback') || 1500);
        const limit = Number(urlObj.searchParams.get('limit') || 100);
        const onChain = await indexOnChainTransfers({
          assetRegistry,
          merchantAddress,
          settlementsFile,
          lookback,
          limit,
          rpcUrl,
        });
        return sendJson(res, 200, onChain);
      }

      if (req.method === 'GET' && path === '/api/index/protocol-breakdown') {
        const records = readSettlements(settlementsFile);
        const summary = summarizeSettlements(records);
        const proxyCount = records.filter((r) => {
          const rt = String(r.route || '');
          if (rt.startsWith('GET /proxy/') || rt.startsWith('/proxy/')) return true;
          try {
            return new URL(rt).pathname.startsWith('/proxy/');
          } catch {
            return false;
          }
        }).length;
        const idemStats = idempotencyStore.counts();
        return sendJson(res, 200, {
          network: STELLAR_TESTNET_CAIP2,
          totalSettlements: summary.totalSettlements,
          protocols: {
            'x402-v2': summary.protocols['x402-v2'] || 0,
            'mpp-pull': summary.protocols['mpp-pull'] || 0,
            'mpp-push': summary.protocols['mpp-push'] || 0,
            proxy: proxyCount,
          },
          assets: summary.assets,
          totalFeeStroops: summary.totalFeeStroops,
          totalFeeXlm: summary.totalFeeXlm,
          medianLatencyMs: summary.medianLatencyMs,
          idempotentReplays: idemStats.idempotentReplays,
          blockedReplays: idemStats.blockedReplays,
          keyConflicts: idemStats.keyConflicts,
        });
      }

      // ---- Localhost-only rate-limited Live Testnet Payment Playground ----
      if (req.method === 'POST' && path === '/api/playground/pay') {
        const remoteIp = String(req.socket?.remoteAddress || '');
        const isLocal = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
        if (!isLocal) {
          return sendProblemJson(res, 403, { error: 'Playground endpoint is restricted to localhost only', instance: path, charged: false });
        }

        const nowMs = Date.now();
        while (playgroundRateWindow.length > 0 && nowMs - playgroundRateWindow[0] > 60_000) {
          playgroundRateWindow.shift();
        }
        if (playgroundRateWindow.length >= PLAYGROUND_LIMIT_PER_MIN) {
          return sendProblemJson(res, 429, { error: 'Playground rate limit reached (20 requests/min)', instance: path, charged: false });
        }
        playgroundRateWindow.push(nowMs);

        const body = await readJsonBody(req);
        const requestedPath = String(body?.endpoint || '/api/v1/network/fees').trim();
        const isAllowedLocalPath =
          requestedPath.startsWith('/api/v1/network/fees') ||
          requestedPath.startsWith('/api/v1/account/') ||
          requestedPath.startsWith('/api/v1/asset/') ||
          requestedPath.startsWith('/proxy/');

        if (!requestedPath.startsWith('/') || requestedPath.startsWith('//') || !isAllowedLocalPath) {
          return sendProblemJson(res, 400, {
            error: 'Invalid playground endpoint. Only local Tollrail routes (/api/v1/* or /proxy/*) are allowed.',
            instance: path,
            charged: false,
          });
        }

        const protocol = String(body?.protocol || 'auto').toLowerCase();
        const asset = String(body?.asset || 'EURC').toUpperCase();
        const dryRun = Boolean(body?.dryRun);
        const idempotencyKey = body?.idempotencyKey ? String(body.idempotencyKey) : null;
        const addr = server.address();
        const selfPort = typeof addr === 'object' && addr ? addr.port : API_PORT;
        const targetUrl = `http://127.0.0.1:${selfPort}${requestedPath}`;

        const pgRes = await payEndpoint(targetUrl, {
          protocol,
          asset,
          maxSpend: '0.50',
          dailyLimit: '25.00',
          allowHosts: ['127.0.0.1', 'localhost'],
          idempotencyKey,
          dryRun,
          wallets,
          rpcUrl,
          horizonUrl,
        });

        let ledger = null;
        let feeStroops = null;
        if (pgRes.txHash) {
          const v = await verifyTransactionOnChain(pgRes.txHash, { rpcUrl, horizonUrl }).catch(() => null);
          ledger = v?.ledger ?? null;
          feeStroops = v?.feeChargedStroops ?? null;
        }
        const { authorizationHeader: _a, paymentSigHeader: _p, ...cleanRes } = pgRes;
        return sendJson(res, 200, { ...cleanRes, ledger, feeStroops, targetPath: requestedPath });
      }

      // ---- @stellar/mpp/channel Metered Streaming Endpoint ----
      if (req.method === 'GET' && path === '/api/v1/stream/ledgers') {
        const channelId = urlObj.searchParams.get('channel') || '';
        if (!/^C[A-Z2-7]{55}$/.test(channelId)) {
          return sendProblemJson(res, 400, {
            error: 'Valid Stellar Testnet channel contract ID (?channel=C...) is required',
            instance: path,
            charged: false,
          });
        }
        // Server-side policy ONLY: strictly ignore client ?chunkPrice, ?currency, ?commitmentKey overrides.
        const chunkPrice = String(opts.channelChunkPrice || process.env.TOLLRAIL_CHANNEL_CHUNK_PRICE || '0.01');
        const minRefundWaitingPeriod = Number(
          opts.minChannelRefundWaitingPeriod ?? process.env.TOLLRAIL_MIN_CHANNEL_WAIT_LEDGERS ?? 60,
        );
        const tokenAsset = defaultMppAsset;

        // Always perform a single live getLedgerEntries check so newly initiated close_start / refunds
        // (CloseEffectiveAtLedger) and low RefundWaitingPeriod can never slip past a stale cache.
        let verifiedChannel;
        try {
          verifiedChannel = await verifyChannelContractOnChain(channelId, {
            expectedWasmHash: CHANNEL_WASM_HASH,
            expectedRecipient: merchantAddress,
            expectedToken: tokenAsset.contractId,
            minRefundWaitingPeriod,
            rpcUrl,
          });
        } catch (verifyErr) {
          return sendProblemJson(res, 403, {
            title: 'Untrusted Payment Channel',
            error: 'CHANNEL_VERIFICATION_FAILED',
            detail: String(verifyErr?.message || verifyErr),
            instance: path,
            charged: false,
          });
        }

        const commitmentPub = verifiedChannel.commitmentKey;
        const gw = await getChannelGateway(channelId, commitmentPub, tokenAsset.contractId);

        const headers = {};
        if (req.headers.authorization) headers.Authorization = String(req.headers.authorization);
        const webReq = new Request(urlObj.toString(), { method: 'GET', headers });
        const chRes = await gw.handle(webReq, {
          amountDecimal: chunkPrice,
          description: `Tollrail metered ledger stream chunk (${chunkPrice} ${tokenAsset.code})`,
        });

        if (!chRes.ok) {
          let detailMsg = 'Provide an @stellar/mpp/channel voucher or close credential in Authorization: Payment.';
          if (req.headers.authorization && chRes.body) {
            try {
              const parsedErr = JSON.parse(chRes.body);
              detailMsg = parsedErr.detail || parsedErr.error || detailMsg;
            } catch {
              detailMsg = String(chRes.body).slice(0, 300) || detailMsg;
            }
          }
          res.writeHead(402, {
            'Content-Type': 'application/problem+json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...(chRes.wwwAuthenticate ? { 'WWW-Authenticate': chRes.wwwAuthenticate } : {}),
          });
          res.end(JSON.stringify({
            type: 'https://tollrail.dev/problems/payment-required',
            title: 'Payment Required',
            status: 402,
            detail: detailMsg,
            instance: path,
            error: 'Payment Required',
            channel: channelId,
            assetCode: tokenAsset.code,
            chunkPrice,
          }));
          return;
        }

        const receipt = decodeMppReceipt(chRes.receiptHeader);
        const fees = await getNetworkFees({ rpcUrl, horizonUrl });
        const isOnChainClose = receipt?.reference && /^[0-9a-fA-F]{64}$/.test(receipt.reference);
        if (isOnChainClose) {
          let ledger = null;
          let feeStroops = null;
          try {
            const v = await verifyTransactionOnChain(receipt.reference, { rpcUrl, horizonUrl });
            ledger = v.ledger;
            feeStroops = v.feeChargedStroops;
          } catch {
            // Non-fatal
          }
          appendSettlement({
            protocol: 'mpp-channel',
            txHash: receipt.reference,
            network: STELLAR_TESTNET_CAIP2,
            ledger,
            assetCode: tokenAsset.code,
            assetContract: tokenAsset.contractId,
            amountStroops: decimalToStroops(chunkPrice, tokenAsset.decimals),
            feeStroops,
            payer: commitmentPub,
            payee: merchantAddress,
            route: `GET ${path}`,
            latencyMs: 0,
          }, settlementsFile);
        }

        return sendJson(
          res,
          200,
          {
            stream: 'ledgers',
            channel: channelId,
            settlementMode: isOnChainClose ? 'on_chain_close' : 'off_chain_voucher',
            txHash: isOnChainClose ? receipt.reference : null,
            latestLedger: fees.latestLedger,
            protocolVersion: fees.protocolVersion,
            protocolCodename: fees.protocolCodename,
            receipt,
          },
          chRes.receiptHeader ? { 'Payment-Receipt': chRes.receiptHeader, 'X-Tollrail-Protocol': 'mpp-channel' } : { 'X-Tollrail-Protocol': 'mpp-channel' },
        );
      }

      // ---- Dual-Protocol Paid Routes & Reverse Proxy ----
      const meta = req.method === 'GET' ? getRouteMeta(path) : null;
      if (meta) {
        const x402Header = req.headers['payment-signature'] || req.headers['x-payment'];
        const authHeader = req.headers.authorization;
        const hasMppAuth = typeof authHeader === 'string' && /^Payment\s+/i.test(authHeader);
        const credentialRaw = hasMppAuth ? authHeader : (typeof x402Header === 'string' ? x402Header : null);
        const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : null;

        // Idempotency & cross-request replay guard (BEFORE touching Soroban RPC, Facilitator, or upstream)
        if (credentialRaw || idempotencyKey) {
          const check = idempotencyStore.check({
            method: req.method,
            path: `${urlObj.pathname}${urlObj.search}`,
            idempotencyKey,
            credentialRaw,
          });
          if (check.action === 'replay_cached') {
            res.writeHead(check.record.status || 200, {
              ...check.record.headers,
              'X-Tollrail-Idempotent-Replay': 'true',
            });
            res.end(check.record.body);
            return;
          }
          if (check.action === 'missing_credential') {
            return sendProblemJson(res, 402, {
              title: 'Payment Credential Required',
              instance: path,
              error: 'CREDENTIAL_REQUIRED',
              detail: check.reason,
              charged: false,
            });
          }
          if (check.action === 'in_flight') {
            return sendProblemJson(res, 409, {
              title: 'Request Already In Flight',
              instance: path,
              error: 'IDEMPOTENCY_IN_FLIGHT',
              detail: check.reason,
              charged: false,
            }, { 'Retry-After': '2' });
          }
          if (check.action === 'conflict_replay') {
            return sendProblemJson(res, 409, {
              title: 'Payment Replay Detected',
              instance: path,
              error: 'REPLAY_DETECTED',
              reason: check.reason,
              previousTxHash: check.previousTxHash,
              charged: false,
            });
          }
          if (check.action === 'conflict_key') {
            return sendProblemJson(res, 409, {
              title: 'Idempotency Key Conflict',
              instance: path,
              error: 'IDEMPOTENCY_KEY_CONFLICT',
              reason: check.reason,
              charged: false,
            });
          }
        }

        const adapter = makeNodeAdapter(req, urlObj);
        const requestedMppMode = String(req.headers['x-tollrail-mpp-mode'] || urlObj.searchParams.get('mppMode') || 'pull').toLowerCase() === 'push'
          ? 'push'
          : 'pull';
        const requestedMppAssetRaw = req.headers['x-tollrail-mpp-asset'] || urlObj.searchParams.get('mppAsset');
        const requestedMppAssetCode = requestedMppAssetRaw ? String(requestedMppAssetRaw).trim().toUpperCase() : null;
        if (requestedMppAssetCode && !mppGateways.has(requestedMppAssetCode)) {
          return sendProblemJson(res, 400, {
            error: `Unsupported MPP asset: ${requestedMppAssetCode}`,
            instance: path,
            supportedAssets: mppSupportedAssetCodes,
            charged: false,
          });
        }
        const selectedMppEntry = mppGateways.get(requestedMppAssetCode || defaultMppAsset.code);
        const selectedMppAsset = selectedMppEntry.asset;
        const selectedMppGateway = selectedMppEntry.gateway;

        // ---- Unpaid request -> return DUAL 402 (x402 v2 + MPP challenge) ----
        if (!credentialRaw) {
          const x402Challenge = await httpServer.processHTTPRequest({
            adapter,
            path: meta.kind === 'proxy' ? path : path,
            method: req.method,
            paymentHeader: undefined,
          });
          const x402Headers = x402Challenge.type === 'payment-error' ? x402Challenge.response.headers : {};
          const webReq = new Request(urlObj.toString(), { method: req.method });
          const mppAmount = String(meta.pricing[selectedMppAsset.code] || meta.pricing.XLM || '0.05');
          const mppChal = await selectedMppGateway.issueChallenge(webReq, {
            amountDecimal: mppAmount,
            description: `Tollrail ${meta.routeKey}`,
            externalId: idempotencyKey || undefined,
            mode: requestedMppMode,
          });

          const dualHeaders = {
            ...x402Headers,
            'Content-Type': 'application/problem+json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...(mppChal.wwwAuthenticate ? { 'WWW-Authenticate': mppChal.wwwAuthenticate } : {}),
          };

          const bodyObj = {
            type: 'https://tollrail.dev/problems/payment-required',
            title: 'Payment Required',
            status: 402,
            detail: `Pay via x402 v2 (PAYMENT-SIGNATURE) or MPP (Authorization: Payment) on ${STELLAR_TESTNET_CAIP2}.`,
            instance: path,
            error: 'Payment Required',
            protocols: ['x402-v2', 'mpp-charge'],
            network: STELLAR_TESTNET_CAIP2,
            route: meta.routeKey,
            x402Options: buildAcceptsOptions(meta.routeKey, meta.pricing, merchantAddress, assetRegistry).map((o) => ({
              assetCode: o.price.extra.assetCode,
              assetContract: o.price.asset,
              amountStroops: o.price.amount,
              displayAmount: o.price.extra.displayAmount,
            })),
            mppChallenge: {
              assetCode: selectedMppAsset.code,
              assetContract: selectedMppAsset.contractId,
              amountDecimal: mppAmount,
              mode: requestedMppMode,
              supportedAssets: mppSupportedAssetCodes,
              header: 'WWW-Authenticate',
            },
            cliExamples: {
              auto: `npx tollrail-pay "${urlObj.toString()}" --asset EURC --max-spend 0.50`,
              mppPullEurc: `npx tollrail-pay "${urlObj.toString()}" --protocol mpp-pull --asset EURC --max-spend 0.50`,
              mppPull: `npx tollrail-pay "${urlObj.toString()}" --protocol mpp-pull --asset XLM --max-spend 0.50`,
              mppPush: `npx tollrail-pay "${urlObj.toString()}" --protocol mpp-push --asset XLM --max-spend 0.50`,
            },
          };
          res.writeHead(402, dualHeaders);
          res.end(JSON.stringify(bodyObj));
          return;
        }

        // Reserve Idempotency-Key synchronously while async verify/fetch/settle runs (blocks parallel double-charge)
        if (idempotencyKey) {
          const resv = idempotencyStore.reserve(idempotencyKey);
          if (!resv.ok) {
            return sendProblemJson(res, 409, {
              title: 'Request Already In Flight',
              instance: path,
              error: 'IDEMPOTENCY_IN_FLIGHT',
              detail: resv.reason,
              charged: false,
            }, { 'Retry-After': '2' });
          }
        }

        try {
          // ---- Route A: MPP (Authorization: Payment ...) ----
          // Pre-fetch credential shape & asset validation before hitting upstream.
          // Note: @stellar/mpp/charge/server combines final cryptographic verify+settle in one handler.
          if (hasMppAuth) {
            const credInfo = extractMppCredentialInfo(authHeader);
            if (!credInfo.validShape) {
              return sendProblemJson(res, 400, {
                error: 'Malformed MPP Authorization: Payment credential',
                instance: path,
                charged: false,
              });
            }
            const credAssetObj = credInfo.currency ? mppAssetByContract.get(credInfo.currency) : null;
            if (credInfo.currency && !credAssetObj) {
              return sendProblemJson(res, 400, {
                error: `Unsupported MPP credential asset contract: ${credInfo.currency}`,
                instance: path,
                supportedAssets: mppSupportedAssetCodes,
                charged: false,
              });
            }

            let fulfilled;
            try {
              fulfilled = await fulfillRoute(meta, urlObj, req.headers);
            } catch (dataErr) {
              const status = dataErr?.statusCode || 502;
              return sendProblemJson(res, status, { error: String(dataErr?.message || dataErr), instance: path, charged: false });
            }

            const t0 = Date.now();
            const mode = credInfo.mode;
            const settleAsset = credAssetObj || selectedMppAsset;
            const settleGateway = mppGateways.get(settleAsset.code).gateway;
            const mppAmount = String(meta.pricing[settleAsset.code] || meta.pricing.XLM || '0.05');
            const webReq = new Request(urlObj.toString(), {
              method: req.method,
              headers: { Authorization: authHeader },
            });

            let mppRes;
            try {
              mppRes = await settleGateway.verifyAndSettle(webReq, {
                amountDecimal: mppAmount,
                description: `Tollrail ${meta.routeKey}`,
                externalId: idempotencyKey || undefined,
                mode,
              });
            } catch (mppErr) {
              return sendProblemJson(res, 402, {
                error: `MPP verification failed: ${String(mppErr?.message || mppErr)}`,
                instance: path,
                charged: false,
              });
            }
            const latencyMs = Date.now() - t0;

            if (!mppRes.ok) {
              res.writeHead(mppRes.status || 402, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                ...(mppRes.wwwAuthenticate ? { 'WWW-Authenticate': mppRes.wwwAuthenticate } : {}),
              });
              res.end(mppRes.body || JSON.stringify({ error: 'MPP payment verification failed' }));
              return;
            }

            const receipt = decodeMppReceipt(mppRes.receiptHeader);
            const txHash = receipt?.reference || null;
            let ledger = null;
            let feeStroops = null;
            let payer = null;
            if (txHash && /^[0-9a-fA-F]{64}$/.test(txHash)) {
              try {
                const onChain = await verifyTransactionOnChain(txHash, { rpcUrl, horizonUrl });
                ledger = onChain.ledger;
                feeStroops = onChain.feeChargedStroops;
                payer = mode === 'push' ? onChain.sourceAccount : null;
              } catch {
                // Non-fatal
              }
            }

            const protoTag = mode === 'push' ? 'mpp-push' : 'mpp-pull';
            appendSettlement(
              {
                protocol: protoTag,
                txHash,
                network: STELLAR_TESTNET_CAIP2,
                ledger,
                assetCode: settleAsset.code,
                assetContract: settleAsset.contractId,
                amountStroops: decimalToStroops(mppAmount, settleAsset.decimals),
                feeStroops,
                payer,
                payee: merchantAddress,
                route: meta.routeKey,
                latencyMs,
                idempotencyKey,
              },
              settlementsFile,
            );

            const outHeaders = {
              'Content-Type': fulfilled.contentType,
              'Cache-Control': 'no-store',
              'X-Tollrail-Protocol': protoTag,
              ...(mppRes.receiptHeader ? { 'Payment-Receipt': mppRes.receiptHeader } : {}),
            };
            idempotencyStore.save({
              method: req.method,
              path: `${urlObj.pathname}${urlObj.search}`,
              idempotencyKey,
              credentialRaw,
              status: 200,
              headers: outHeaders,
              body: fulfilled.body,
              txHash,
            });
            res.writeHead(200, outHeaders);
            res.end(fulfilled.body);
            return;
          }

          // ---- Route B: x402 v2 — strict VERIFY -> FETCH -> SETTLE ----
          let processResult;
          try {
            processResult = await httpServer.processHTTPRequest({
              adapter,
              path,
              method: req.method,
              paymentHeader: x402Header,
            });
          } catch (x402Err) {
            return sendProblemJson(res, 400, {
              error: `Malformed x402 PAYMENT-SIGNATURE header: ${String(x402Err?.message || x402Err)}`,
              instance: path,
              charged: false,
            });
          }
          if (processResult.type === 'payment-error') {
            const { status, headers, body } = processResult.response;
            res.writeHead(status, headers);
            res.end(typeof body === 'string' ? body : JSON.stringify(body));
            return;
          }

          // Payment is cryptographically verified BEFORE touching upstream!
          let fulfilled;
          try {
            fulfilled = await fulfillRoute(meta, urlObj, req.headers);
          } catch (dataErr) {
            const status = dataErr?.statusCode || 502;
            return sendProblemJson(res, status, { error: String(dataErr?.message || dataErr), instance: path, charged: false });
          }

          if (processResult.type === 'payment-verified') {
            const settleResult = await httpServer.processSettlement(
              processResult.paymentPayload,
              processResult.paymentRequirements,
              processResult.declaredExtensions,
            );
            if (!settleResult.success) {
              return sendProblemJson(res, 402, {
                error: 'Settlement failed',
                reason: settleResult.errorReason || 'unknown',
                instance: path,
                charged: false,
              });
            }

            let txHash = null;
            const respHdr = settleResult.headers?.['PAYMENT-RESPONSE'] || settleResult.headers?.['payment-response'];
            if (respHdr) {
              try {
                const decodedResp = JSON.parse(Buffer.from(respHdr, 'base64').toString('utf8'));
                txHash = decodedResp?.transaction || null;
              } catch {
                txHash = null;
              }
            }

            const outHeaders = {
              'Content-Type': fulfilled.contentType,
              'Cache-Control': 'no-store',
              'X-Tollrail-Protocol': 'x402-v2',
              ...settleResult.headers,
            };
            idempotencyStore.save({
              method: req.method,
              path: `${urlObj.pathname}${urlObj.search}`,
              idempotencyKey,
              credentialRaw,
              status: 200,
              headers: outHeaders,
              body: fulfilled.body,
              txHash,
            });
            res.writeHead(200, outHeaders);
            res.end(fulfilled.body);
            return;
          }

          res.writeHead(200, { 'Content-Type': fulfilled.contentType });
          res.end(fulfilled.body);
          return;
        } finally {
          if (idempotencyKey) idempotencyStore.release(idempotencyKey);
        }
      }

      // ---- Static Dashboard UI ----
      if (req.method === 'GET' && serveStaticFile(res, path)) return;

      return sendProblemJson(res, 404, { error: 'Not found', instance: path });
    } catch (err) {
      return sendProblemJson(res, 500, { error: String(err?.message || err), instance: path, charged: false });
    }
  });

  return { server, assetRegistry, mppAsset, merchantAddress, facilitatorUrl, proxyConfig };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApiApp()
    .then(({ server }) => {
      server.listen(API_PORT, '127.0.0.1', () => {
        console.log(`Tollrail API, Proxy & Dashboard listening on http://127.0.0.1:${API_PORT}`);
      });
    })
    .catch((err) => {
      console.error('API startup failed:', err.message);
      process.exitCode = 1;
    });
}
