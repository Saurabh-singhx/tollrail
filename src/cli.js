// Auto-negotiating dual-protocol CLI Checkout Client for Tollrail.
// Supports BOTH x402 v2 (EURC/XLM/USDC) and @stellar/mpp (sponsored pull & self-broadcast push).
// Enforces --max-spend, --daily-limit, and --allow-host BEFORE signing anything.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import {
  DEFAULT_HORIZON_URL,
  DEFAULT_RPC_URL,
  EXPERT_TX_BASE,
  LOCAL_DIR,
  SPEND_LEDGER_FILE,
  STELLAR_TESTNET_CAIP2,
  TOKEN_DECIMALS,
  decimalToStroops,
  loadWallets,
  stroopsToDecimal,
} from './config.js';
import { createMppAuthorization, decodeMppReceipt } from './mpp_bridge.js';
import { assertSafeChallenge } from './wallet_guard.js';

export const DEFAULT_IDEM_CACHE_FILE = join(LOCAL_DIR, 'idem-client-cache.json');

function readIdemCache(filePath = DEFAULT_IDEM_CACHE_FILE) {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveIdemCacheEntry(key, entry, filePath = DEFAULT_IDEM_CACHE_FILE) {
  if (!key) return;
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cache = readIdemCache(filePath);
  cache[String(key).trim()] = { ...entry, savedAt: new Date().toISOString() };
  writeFileSync(filePath, JSON.stringify(cache, null, 2), { encoding: 'utf8', mode: 0o600 });
}

export function isHostAllowed(urlStr, allowHosts = []) {
  if (!allowHosts || allowHosts.length === 0) return true;
  const host = new URL(urlStr).hostname.toLowerCase();
  return allowHosts.some((raw) => {
    const allowed = String(raw).trim().toLowerCase();
    return allowed === host || (allowed === 'localhost' && host === '127.0.0.1') || (allowed === '127.0.0.1' && host === 'localhost');
  });
}

export function selectAcceptOption(accepts = [], preferredAsset = 'EURC', assetCodeByContract = {}) {
  const target = String(preferredAsset || 'EURC').toUpperCase();
  for (const opt of accepts) {
    const code = String(opt?.extra?.assetCode || assetCodeByContract[opt?.asset] || '').toUpperCase();
    if (code === target) return opt;
  }
  return null;
}

export function chooseProtocol({ protocol = 'auto', hasX402 = false, hasMpp = false, preferredAsset = 'EURC' }) {
  const p = String(protocol || 'auto').toLowerCase();
  if (p === 'x402' || p === 'x402-v2') {
    if (!hasX402) throw new Error('Server did not advertise an x402 v2 PAYMENT-REQUIRED challenge');
    return 'x402-v2';
  }
  if (p === 'mpp-pull' || p === 'mpp') {
    if (!hasMpp) throw new Error('Server did not advertise an MPP WWW-Authenticate: Payment challenge');
    return 'mpp-pull';
  }
  if (p === 'mpp-push') {
    if (!hasMpp) throw new Error('Server did not advertise an MPP WWW-Authenticate: Payment challenge');
    return 'mpp-push';
  }
  // Auto mode: prefer x402 when requesting non-XLM multi-asset or x402 is available; fall back to MPP.
  if (hasX402 && String(preferredAsset).toUpperCase() !== 'MPP') return 'x402-v2';
  if (hasMpp) return 'mpp-pull';
  if (hasX402) return 'x402-v2';
  throw new Error('Server returned HTTP 402 with neither x402 v2 nor MPP challenge headers');
}

export function readSpendLedger(filePath = SPEND_LEDGER_FILE) {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

export function recordSpend(assetCode, atomicAmount, { filePath = SPEND_LEDGER_FILE, dayKey } = {}) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ledger = readSpendLedger(filePath);
  const day = dayKey || new Date().toISOString().slice(0, 10);
  if (!ledger[day]) ledger[day] = {};
  const prev = BigInt(String(ledger[day][assetCode] || '0'));
  const next = prev + BigInt(String(atomicAmount || '0'));
  ledger[day][assetCode] = next.toString();
  writeFileSync(filePath, JSON.stringify(ledger, null, 2), { encoding: 'utf8', mode: 0o600 });
  return next.toString();
}

export function checkSpendPolicy({ amountAtomic, assetCode, maxSpendDecimal, dailyLimitDecimal, ledgerFile = SPEND_LEDGER_FILE, dayKey }) {
  const amount = BigInt(String(amountAtomic));
  if (maxSpendDecimal !== null && maxSpendDecimal !== undefined) {
    const cap = BigInt(decimalToStroops(String(maxSpendDecimal), TOKEN_DECIMALS));
    if (amount > cap) {
      throw new Error(
        `Spend cap blocked: endpoint asks ${stroopsToDecimal(amount, TOKEN_DECIMALS)} ${assetCode}, exceeds --max-spend ${maxSpendDecimal} ${assetCode}`,
      );
    }
  }
  if (dailyLimitDecimal !== null && dailyLimitDecimal !== undefined) {
    const day = dayKey || new Date().toISOString().slice(0, 10);
    const ledger = readSpendLedger(ledgerFile);
    const spentToday = BigInt(String(ledger[day]?.[assetCode] || '0'));
    const dailyCap = BigInt(decimalToStroops(String(dailyLimitDecimal), TOKEN_DECIMALS));
    if (spentToday + amount > dailyCap) {
      throw new Error(
        `Daily budget blocked: ${stroopsToDecimal(spentToday + amount, TOKEN_DECIMALS)} ${assetCode} exceeds --daily-limit ${dailyLimitDecimal} ${assetCode}`,
      );
    }
  }
  return true;
}

export async function payEndpoint(url, opts = {}) {
  const {
    protocol = 'auto',
    asset = 'EURC',
    maxSpend = null,
    dailyLimit = null,
    allowHosts = [],
    allowMainnet = false,
    idempotencyKey = null,
    dryRun = false,
    wallets = null,
    rpcUrl = DEFAULT_RPC_URL,
    horizonUrl = DEFAULT_HORIZON_URL,
    ledgerFile = SPEND_LEDGER_FILE,
    idempotencyCacheFile = DEFAULT_IDEM_CACHE_FILE,
    fetchImpl = fetch,
  } = opts;

  if (!isHostAllowed(url, allowHosts)) {
    throw new Error(`Host policy blocked: ${new URL(url).hostname} is not in --allow-host [${allowHosts.join(', ')}]`);
  }

  // If retrying a previously paid Idempotency-Key for this exact URL, resend the matching
  // signed credential directly so the server returns the cached 200 without re-charging.
  if (idempotencyKey && !dryRun) {
    const cached = readIdemCache(idempotencyCacheFile)[String(idempotencyKey).trim()];
    if (cached && cached.url === url && cached.headerName && cached.credential) {
      if (cached.amountStroops && cached.assetCode) {
        checkSpendPolicy({
          amountAtomic: cached.amountStroops,
          assetCode: cached.assetCode,
          maxSpendDecimal: maxSpend,
          dailyLimitDecimal: dailyLimit,
          ledgerFile,
        });
      }
      const replayRes = await fetchImpl(url, {
        headers: {
          Accept: 'application/json',
          'Idempotency-Key': idempotencyKey,
          [cached.headerName]: cached.credential,
        },
      });
      if (replayRes.status === 409) {
        const errBody = await replayRes.json().catch(() => null);
        throw new Error(
          `Idempotent retry blocked (HTTP 409): ${errBody?.error || errBody?.detail || 'conflict'} — refusing to sign a second payment`,
        );
      }
      if (replayRes.ok) {
        const isReplay = replayRes.headers.get('x-tollrail-idempotent-replay') === 'true';
        const respHdr = replayRes.headers.get('payment-response') || replayRes.headers.get('PAYMENT-RESPONSE');
        const receiptHdr = replayRes.headers.get('payment-receipt') || replayRes.headers.get('Payment-Receipt');
        const settlement = respHdr ? decodePaymentResponseHeader(respHdr) : null;
        const receipt = receiptHdr ? decodeMppReceipt(receiptHdr) : null;
        const txHash = cached.txHash || settlement?.transaction || receipt?.reference || null;
        // If first send never reached the server (!isReplay), this retry actually settled — record spend!
        if (!isReplay && cached.assetCode && cached.amountStroops) {
          recordSpend(cached.assetCode, cached.amountStroops, { filePath: ledgerFile });
        }
        if (txHash && !cached.txHash) {
          saveIdemCacheEntry(idempotencyKey, { ...cached, txHash }, idempotencyCacheFile);
        }
        const data = await replayRes.json().catch(() => null);
        return {
          paid: true,
          protocol: cached.protocol || 'x402-v2',
          status: replayRes.status,
          idempotentReplay: isReplay,
          assetCode: cached.assetCode || null,
          assetContract: cached.assetContract || null,
          amountStroops: cached.amountStroops || null,
          amountDecimal: cached.amountDecimal || null,
          payer: cached.payer || null,
          txHash,
          explorerUrl: txHash ? `${EXPERT_TX_BASE}${txHash}` : null,
          ...(cached.headerName === 'PAYMENT-SIGNATURE'
            ? { paymentSigHeader: cached.credential, settlement }
            : { authorizationHeader: cached.credential, receipt }),
          data,
        };
      }
    }
  }

  const reqHeaders = { Accept: 'application/json' };
  if (idempotencyKey) reqHeaders['Idempotency-Key'] = idempotencyKey;
  const protoLower = String(protocol).toLowerCase();
  if (protoLower === 'mpp-push') reqHeaders['X-Tollrail-Mpp-Mode'] = 'push';
  if (protoLower === 'mpp' || protoLower === 'mpp-pull' || protoLower === 'mpp-push') {
    reqHeaders['X-Tollrail-Mpp-Asset'] = String(asset || 'XLM').toUpperCase();
  }

  // Step 1: initial request expecting HTTP 402
  const firstRes = await fetchImpl(url, { headers: reqHeaders });
  if (firstRes.status !== 402) {
    const data = await firstRes.json().catch(() => null);
    return { paid: false, status: firstRes.status, data };
  }

  const x402ReqHeader = firstRes.headers.get('payment-required') || firstRes.headers.get('PAYMENT-REQUIRED');
  const wwwAuthHeader = firstRes.headers.get('www-authenticate') || firstRes.headers.get('WWW-AUTHENTICATE');
  const hasMpp = Boolean(wwwAuthHeader && /^Payment\s+/i.test(wwwAuthHeader));
  const bodyJson = await firstRes.json().catch(() => ({}));

  const walletBundle = wallets || loadWallets();
  const assetCodeByContract = {};
  for (const [code, info] of Object.entries(walletBundle?.assets || {})) {
    if (info?.contractId) assetCodeByContract[info.contractId] = code;
  }

  const paymentRequired = x402ReqHeader ? decodePaymentRequiredHeader(x402ReqHeader) : null;
  const accepts = paymentRequired?.accepts || [];
  const chosenProto = chooseProtocol({
    protocol,
    hasX402: Boolean(paymentRequired),
    hasMpp,
    preferredAsset: asset,
  });

  if (dryRun) {
    return {
      paid: false,
      dryRun: true,
      status: 402,
      selectedProtocol: chosenProto,
      x402Options: accepts.map((a) => ({
        assetCode: a?.extra?.assetCode || assetCodeByContract[a.asset] || 'UNKNOWN',
        assetContract: a.asset,
        amountDecimal: stroopsToDecimal(a.amount, TOKEN_DECIMALS),
      })),
      mppChallenge: hasMpp ? bodyJson.mppChallenge || { header: 'WWW-Authenticate: Payment ...' } : null,
    };
  }

  // ---- MPP payment flow (sponsored pull OR client-broadcast push) ----
  if (chosenProto === 'mpp-pull' || chosenProto === 'mpp-push') {
    const mode = chosenProto === 'mpp-push' ? 'push' : 'pull';
    const mppMeta = bodyJson?.mppChallenge || {};
    const mppAssetCode = String(mppMeta.assetCode || 'XLM').toUpperCase();
    const mppAmountAtomic = decimalToStroops(String(mppMeta.amountDecimal || '0.05'), TOKEN_DECIMALS);

    checkSpendPolicy({
      amountAtomic: mppAmountAtomic,
      assetCode: mppAssetCode,
      maxSpendDecimal: maxSpend,
      dailyLimitDecimal: dailyLimit,
      ledgerFile,
    });
    assertSafeChallenge({
      network: bodyJson?.network || STELLAR_TESTNET_CAIP2,
      assetContract: mppMeta.assetContract || null,
      amountAtomic: mppAmountAtomic,
      maxSpendDecimal: maxSpend,
      allowMainnet,
    });

    const { authorization } = await createMppAuthorization({
      wwwAuthenticate: wwwAuthHeader,
      secretKey: walletBundle.accounts.buyer.secretKey,
      mode,
      rpcUrl,
      requestUrl: url,
    });

    // Persist credential BEFORE sending so a lost HTTP response can recover via idempotent retry.
    if (idempotencyKey) {
      saveIdemCacheEntry(idempotencyKey, {
        url,
        headerName: 'Authorization',
        credential: authorization,
        protocol: chosenProto,
        assetCode: mppAssetCode,
        assetContract: mppMeta.assetContract || null,
        amountStroops: mppAmountAtomic,
        amountDecimal: stroopsToDecimal(mppAmountAtomic, TOKEN_DECIMALS),
        payer: walletBundle.accounts.buyer.publicKey,
      }, idempotencyCacheFile);
    }

    const retryHeaders = {
      Accept: 'application/json',
      Authorization: authorization,
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    };
    const paidRes = await fetchImpl(url, { headers: retryHeaders });
    const receiptHdr = paidRes.headers.get('payment-receipt') || paidRes.headers.get('Payment-Receipt');
    const receipt = decodeMppReceipt(receiptHdr);
    const data = await paidRes.json().catch(() => null);

    if (!paidRes.ok) {
      throw new Error(`MPP paid request failed (HTTP ${paidRes.status}): ${JSON.stringify(data || receipt)}`);
    }

    const isReplay = paidRes.headers.get('x-tollrail-idempotent-replay') === 'true';
    if (!isReplay) recordSpend(mppAssetCode, mppAmountAtomic, { filePath: ledgerFile });

    const txHash = receipt?.reference || null;
    if (idempotencyKey && txHash) {
      saveIdemCacheEntry(idempotencyKey, {
        url,
        headerName: 'Authorization',
        credential: authorization,
        protocol: chosenProto,
        assetCode: mppAssetCode,
        assetContract: mppMeta.assetContract || null,
        amountStroops: mppAmountAtomic,
        amountDecimal: stroopsToDecimal(mppAmountAtomic, TOKEN_DECIMALS),
        payer: walletBundle.accounts.buyer.publicKey,
        txHash,
      }, idempotencyCacheFile);
    }
    return {
      paid: true,
      protocol: chosenProto,
      status: paidRes.status,
      idempotentReplay: isReplay,
      assetCode: mppAssetCode,
      assetContract: mppMeta.assetContract || null,
      amountStroops: mppAmountAtomic,
      amountDecimal: stroopsToDecimal(mppAmountAtomic, TOKEN_DECIMALS),
      payer: walletBundle.accounts.buyer.publicKey,
      txHash,
      explorerUrl: txHash ? `${EXPERT_TX_BASE}${txHash}` : null,
      receipt,
      authorizationHeader: authorization,
      data,
    };
  }

  // ---- x402 v2 payment flow (EURC SAC / XLM SAC / optional USDC SAC) ----
  const chosen = selectAcceptOption(accepts, asset, assetCodeByContract);
  if (!chosen) {
    const offered = accepts.map((a) => a?.extra?.assetCode || assetCodeByContract[a.asset] || a.asset).join(', ');
    throw new Error(`Requested asset "${asset}" not offered by endpoint. Available: [${offered}]`);
  }

  const assetCode = String(chosen?.extra?.assetCode || assetCodeByContract[chosen.asset] || asset).toUpperCase();
  const amountDecimal = stroopsToDecimal(chosen.amount, TOKEN_DECIMALS);

  checkSpendPolicy({
    amountAtomic: chosen.amount,
    assetCode,
    maxSpendDecimal: maxSpend,
    dailyLimitDecimal: dailyLimit,
    ledgerFile,
  });
  assertSafeChallenge({
    network: chosen.network || bodyJson?.network || STELLAR_TESTNET_CAIP2,
    assetContract: chosen.asset,
    payTo: chosen.payTo,
    amountAtomic: chosen.amount,
    maxSpendDecimal: maxSpend,
    allowMainnet,
  });

  const buyerSigner = createEd25519Signer(walletBundle.accounts.buyer.secretKey, STELLAR_TESTNET_CAIP2);
  const clientScheme = new ExactStellarScheme(buyerSigner, { url: rpcUrl, horizonUrl });

  const partialPayload = await clientScheme.createPaymentPayload(paymentRequired.x402Version || 2, chosen);
  const paymentPayload = {
    x402Version: paymentRequired.x402Version || 2,
    resource: paymentRequired.resource,
    accepted: chosen,
    payload: partialPayload.payload,
  };
  const paymentSigHeader = encodePaymentSignatureHeader(paymentPayload);

  // Persist credential BEFORE sending so a lost HTTP response can recover via idempotent retry.
  if (idempotencyKey) {
    saveIdemCacheEntry(idempotencyKey, {
      url,
      headerName: 'PAYMENT-SIGNATURE',
      credential: paymentSigHeader,
      protocol: 'x402-v2',
      assetCode,
      assetContract: chosen.asset,
      amountStroops: chosen.amount,
      amountDecimal,
      payer: buyerSigner.address,
    }, idempotencyCacheFile);
  }

  const retryHeaders = {
    Accept: 'application/json',
    'PAYMENT-SIGNATURE': paymentSigHeader,
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  };
  const paidRes = await fetchImpl(url, { headers: retryHeaders });
  const respHeader = paidRes.headers.get('payment-response') || paidRes.headers.get('PAYMENT-RESPONSE');
  const settlement = respHeader ? decodePaymentResponseHeader(respHeader) : null;
  const data = await paidRes.json().catch(() => null);

  if (!paidRes.ok) {
    throw new Error(`Paid request failed (HTTP ${paidRes.status}): ${JSON.stringify(data || settlement)}`);
  }

  const isReplay = paidRes.headers.get('x-tollrail-idempotent-replay') === 'true';
  if (!isReplay) recordSpend(assetCode, chosen.amount, { filePath: ledgerFile });

  const txHash = settlement?.transaction || null;
  if (idempotencyKey && txHash) {
    saveIdemCacheEntry(idempotencyKey, {
      url,
      headerName: 'PAYMENT-SIGNATURE',
      credential: paymentSigHeader,
      protocol: 'x402-v2',
      assetCode,
      assetContract: chosen.asset,
      amountStroops: chosen.amount,
      amountDecimal,
      payer: buyerSigner.address,
      txHash,
    }, idempotencyCacheFile);
  }
  return {
    paid: true,
    protocol: 'x402-v2',
    status: paidRes.status,
    idempotentReplay: isReplay,
    assetCode,
    assetContract: chosen.asset,
    amountStroops: chosen.amount,
    amountDecimal,
    payer: buyerSigner.address,
    payTo: chosen.payTo,
    txHash,
    explorerUrl: txHash ? `${EXPERT_TX_BASE}${txHash}` : null,
    settlement,
    paymentSigHeader,
    data,
  };
}
