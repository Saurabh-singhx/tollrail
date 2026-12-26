// Shared Tollrail configuration, asset definitions, and exact stroops utilities.
// Never logs or returns secret keys outside explicit local wallet loader calls.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LOCAL_DIR = join(PROJECT_ROOT, '.tollrail-local');
export const WALLETS_FILE = join(LOCAL_DIR, 'wallets.json');
export const SPEND_LEDGER_FILE = join(LOCAL_DIR, 'spend-ledger.json');
export const DATA_DIR = join(PROJECT_ROOT, 'data');
export const SETTLEMENTS_FILE = join(DATA_DIR, 'settlements.jsonl');
export const REPLAY_FILE = join(DATA_DIR, 'replay.json');
export const MPP_REPLAY_FILE = join(DATA_DIR, 'mpp-replay.json');
export const IDEMPOTENCY_FILE = join(DATA_DIR, 'idempotency.json');
export const DEFAULT_PROXY_CONFIG = join(PROJECT_ROOT, 'tollrail.routes.example.json');

export const STELLAR_TESTNET_CAIP2 = 'stellar:testnet';
export const STELLAR_TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
export const NATIVE_XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const USDC_TESTNET_SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const TOKEN_DECIMALS = 7;
export const STROOPS_PER_UNIT = 10_000_000n;

export const DEFAULT_RPC_URL = process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';
export const DEFAULT_HORIZON_URL = process.env.STELLAR_HORIZON_URL || 'https://horizon-testnet.stellar.org';
export const DEFAULT_FRIENDBOT_URL = process.env.FRIENDBOT_URL || 'https://friendbot.stellar.org';
export const FACILITATOR_PORT = Number(process.env.FACILITATOR_PORT || 4021);
export const API_PORT = Number(process.env.API_PORT || 4020);
export const PROXY_PORT = Number(process.env.PROXY_PORT || 4022);
export const FACILITATOR_URL = (process.env.FACILITATOR_URL || `http://127.0.0.1:${FACILITATOR_PORT}`).replace(/\/+$/, '');
export const FACILITATOR_API_KEY = process.env.FACILITATOR_API_KEY || '';
export const ENABLE_USDC_TESTNET = String(process.env.ENABLE_USDC_TESTNET || '').toLowerCase() === 'true';

export const EXPERT_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
export const EXPERT_CONTRACT_BASE = 'https://stellar.expert/explorer/testnet/contract/';
export const EXPERT_ACCOUNT_BASE = 'https://stellar.expert/explorer/testnet/account/';

export const ENDPOINT_PRICES = {
  'GET /api/v1/network/fees': {
    label: 'Network Fees & Protocol 30 Telemetry',
    EURC: '0.01',
    XLM: '0.05',
    USDC: '0.01',
    description: 'Live Protocol 30 "Bell" fee stats, ledger close metrics, and recommended classic/Soroban fee tiers.',
  },
  'GET /api/v1/account/[address]/forensics': {
    label: 'Account & CAP-84 Muxed Forensics',
    EURC: '0.02',
    XLM: '0.10',
    USDC: '0.02',
    description: 'Balances, trustlines, reserve breakdown, and recent payments for G-accounts, M-muxed accounts, and Protocol 30 CAP-84 W-muxed contracts.',
  },
  'GET /api/v1/asset/[contractId]/inspect': {
    label: 'SEP-41 Asset & SAC Inspector',
    EURC: '0.02',
    XLM: '0.10',
    USDC: '0.02',
    description: 'On-chain SEP-41 contract/SAC metadata, ledger durability, and recent transfer event counts via Soroban getEvents.',
  },
};

/**
 * Converts a decimal token string (e.g. "0.01", "1.5") to exact atomic stroops string (7 decimals).
 */
export function decimalToStroops(decimalStr, decimals = TOKEN_DECIMALS) {
  const s = String(decimalStr ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) {
    throw new Error(`Invalid decimal token amount: "${s}"`);
  }
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) {
    throw new Error(`Amount "${s}" exceeds ${decimals} decimals`);
  }
  const paddedFrac = frac.padEnd(decimals, '0');
  const atomic = BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(paddedFrac || '0');
  return atomic.toString();
}

/**
 * Formats an atomic stroops integer/string back into a clean decimal string (7 decimals max).
 */
export function stroopsToDecimal(stroops, decimals = TOKEN_DECIMALS) {
  const n = BigInt(String(stroops ?? '0'));
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  const formatted = frac ? `${whole}.${frac}` : `${whole}`;
  return neg ? `-${formatted}` : formatted;
}

export function loadWallets(filePath = WALLETS_FILE) {
  if (!existsSync(filePath)) {
    throw new Error(
      `Local Testnet wallets not found at ${filePath}. Run "npm run setup:testnet" first.`,
    );
  }
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function buildPublicAssetRegistry(wallets, { includeUsdc = ENABLE_USDC_TESTNET } = {}) {
  const assets = [];
  if (wallets?.assets?.EURC?.contractId) {
    assets.push({
      code: 'EURC',
      contractId: wallets.assets.EURC.contractId,
      issuer: wallets.assets.EURC.issuer,
      decimals: TOKEN_DECIMALS,
      kind: 'issued_sac',
    });
  }
  assets.push({
    code: 'XLM',
    contractId: NATIVE_XLM_SAC,
    issuer: null,
    decimals: TOKEN_DECIMALS,
    kind: 'native_sac',
  });
  if (includeUsdc) {
    assets.push({
      code: 'USDC',
      contractId: USDC_TESTNET_SAC,
      issuer: null,
      decimals: TOKEN_DECIMALS,
      kind: 'usdc_sac',
    });
  }
  return assets;
}

export function resolveAssetCode(contractId, assetRegistry) {
  const match = assetRegistry.find((a) => a.contractId === contractId);
  return match ? match.code : 'UNKNOWN';
}

export function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        rejectPromise(new Error(`Request body exceeded ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        rejectPromise(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', rejectPromise);
  });
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

const PROBLEM_TITLES = {
  400: 'Bad Request',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
};

/**
 * Emits an RFC 9457 Problem Details JSON response (`application/problem+json`)
 * while preserving `error` / `charged` fields for backwards compatibility.
 */
export function sendProblemJson(res, status, payload = {}, extraHeaders = {}) {
  const code = Number(status) || 500;
  const detail = payload.detail || payload.reason || payload.error || PROBLEM_TITLES[code] || 'Error';
  const slug = String(payload.error || PROBLEM_TITLES[code] || 'error')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'error';
  const problem = {
    type: payload.type || `https://tollrail.dev/problems/${slug}`,
    title: payload.title || PROBLEM_TITLES[code] || 'Error',
    status: code,
    detail: String(detail),
    ...(payload.instance ? { instance: payload.instance } : {}),
    ...payload,
  };
  res.writeHead(code, {
    'Content-Type': 'application/problem+json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(problem));
}
