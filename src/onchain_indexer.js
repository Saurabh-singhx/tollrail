// Live Soroban Testnet RPC `getEvents` SAC Transfer Indexer & Reconciliation Engine.
// Queries `getEvents` with `xdrFormat: "json"` across EURC SAC, Native XLM SAC (and optional USDC SAC),
// decodes both flat `i128` and `{ map: [{ key: { symbol: "amount" }, val: { i128 } }] }` value payloads,
// and reconciles on-chain transfer events against Tollrail's local settlement ledger.

import { Address } from '@stellar/stellar-sdk';
import {
  DEFAULT_RPC_URL,
  EXPERT_TX_BASE,
  NATIVE_XLM_SAC,
  TOKEN_DECIMALS,
  stroopsToDecimal,
} from './config.js';
import { readSettlements } from './store.js';

// Base64-encoded ScVal symbol "transfer"
export const TRANSFER_TOPIC_B64 = 'AAAADwAAAAh0cmFuc2Zlcg==';

async function rpcCall(method, params, rpcUrl = DEFAULT_RPC_URL) {
  const body = params !== undefined ? { jsonrpc: '2.0', id: 1, method, params } : { jsonrpc: '2.0', id: 1, method };
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Soroban RPC ${method} HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) {
    const err = new Error(`Soroban RPC ${method}: ${data.error.message || JSON.stringify(data.error)}`);
    err.code = data.error.code;
    throw err;
  }
  return data.result;
}

export function extractAmountFromValueJson(valueJson) {
  if (!valueJson) return '0';
  if (typeof valueJson.i128 === 'string' || typeof valueJson.i128 === 'number') {
    return String(valueJson.i128);
  }
  if (valueJson.i128 && typeof valueJson.i128 === 'object') {
    // Handle hi/lo split representation defensively
    const hi = BigInt(valueJson.i128.hi ?? 0);
    const lo = BigInt(valueJson.i128.lo ?? 0);
    return ((hi << 64n) + lo).toString();
  }
  if (Array.isArray(valueJson.map)) {
    const amtEntry = valueJson.map.find(
      (entry) => entry?.key?.symbol === 'amount' || entry?.key?.string === 'amount',
    );
    if (amtEntry?.val) return extractAmountFromValueJson(amtEntry.val);
  }
  return '0';
}

export function decodeSacTransferEvent(rawEvent, assetCodeByContract = {}) {
  const topics = Array.isArray(rawEvent?.topicJson) ? rawEvent.topicJson : [];
  const from = topics[1]?.address ?? null;
  const to = topics[2]?.address ?? null;
  const assetLabel = topics[3]?.string ?? topics[3]?.symbol ?? null;
  const amountStroops = extractAmountFromValueJson(rawEvent?.valueJson);
  const contractId = rawEvent?.contractId ?? null;
  const assetCode = assetCodeByContract[contractId] || (contractId === NATIVE_XLM_SAC ? 'XLM' : 'UNKNOWN');

  return {
    id: rawEvent?.id ?? null,
    contractId,
    assetCode,
    assetLabel,
    from,
    to,
    amountStroops,
    amountDecimal: stroopsToDecimal(amountStroops, TOKEN_DECIMALS),
    txHash: rawEvent?.txHash ?? null,
    explorerUrl: rawEvent?.txHash ? `${EXPERT_TX_BASE}${rawEvent.txHash}` : null,
    ledger: rawEvent?.ledger ?? null,
    ledgerClosedAt: rawEvent?.ledgerClosedAt ?? null,
  };
}

function encodeAddressTopicB64(stellarAddress) {
  if (!stellarAddress) return null;
  try {
    return Address.fromString(stellarAddress).toScVal().toXDR('base64');
  } catch {
    return null;
  }
}

async function fetchEventsWithClamp(params, rpcUrl, oldestLedger) {
  const safeParams = {
    ...params,
    startLedger: Math.max(oldestLedger || 1, params.startLedger),
  };
  try {
    return await rpcCall('getEvents', safeParams, rpcUrl);
  } catch (err) {
    // Recover cleanly if RPC rotated its oldest ledger between getHealth and getEvents
    const match = String(err?.message || '').match(/range:\s*(\d+)/i);
    if (match) {
      safeParams.startLedger = Number(match[1]) + 10;
      return rpcCall('getEvents', safeParams, rpcUrl);
    }
    throw err;
  }
}

export async function indexOnChainTransfers({
  assetRegistry = [],
  merchantAddress = null,
  settlementsFile = undefined,
  lookback = 1500,
  limit = 100,
  rpcUrl = DEFAULT_RPC_URL,
} = {}) {
  const safeLookback = Math.max(10, Math.min(10_000, Number(lookback) || 1500));
  const health = await rpcCall('getHealth', undefined, rpcUrl);
  const latestLedger = Number(health?.latestLedger || 0);
  const oldestLedger = Number(health?.oldestLedger || 1);
  const startLedger = Math.max(oldestLedger, latestLedger - safeLookback);

  const assetCodeByContract = {};
  const contractIds = [];
  for (const a of assetRegistry) {
    if (a?.contractId) {
      assetCodeByContract[a.contractId] = a.code;
      contractIds.push(a.contractId);
    }
  }
  if (!assetCodeByContract[NATIVE_XLM_SAC]) {
    assetCodeByContract[NATIVE_XLM_SAC] = 'XLM';
    contractIds.push(NATIVE_XLM_SAC);
  }

  // Targeted filter: EURC SAC (all transfers) + XLM SAC (to merchant, or all if merchant absent)
  const filters = [];
  const eurcContracts = contractIds.filter((id) => id !== NATIVE_XLM_SAC);
  if (eurcContracts.length > 0) {
    filters.push({
      type: 'contract',
      contractIds: eurcContracts,
      topics: [[TRANSFER_TOPIC_B64, '*', '*', '**']],
    });
  }

  const merchantTopicB64 = encodeAddressTopicB64(merchantAddress);
  if (merchantTopicB64) {
    filters.push({
      type: 'contract',
      contractIds: [NATIVE_XLM_SAC],
      topics: [[TRANSFER_TOPIC_B64, '*', merchantTopicB64, '**']],
    });
  } else {
    filters.push({
      type: 'contract',
      contractIds: [NATIVE_XLM_SAC],
      topics: [[TRANSFER_TOPIC_B64, '*', '*', '**']],
    });
  }

  const rawEvents = [];
  let cursor = null;
  const maxPages = 2;
  for (let page = 0; page < maxPages; page++) {
    const reqParams = {
      xdrFormat: 'json',
      filters,
      pagination: { limit: Math.max(10, Math.min(200, limit)) },
    };
    if (cursor) reqParams.pagination.cursor = cursor;
    else reqParams.startLedger = startLedger;

    const res = await fetchEventsWithClamp(reqParams, rpcUrl, oldestLedger);
    const batch = Array.isArray(res?.events) ? res.events : [];
    rawEvents.push(...batch);
    cursor = res?.cursor || null;
    if (!cursor || batch.length < reqParams.pagination.limit) break;
  }

  // Cross-reference against Tollrail's local settlement ledger
  const localRecords = readSettlements(settlementsFile);
  const localByTx = new Map();
  for (const r of localRecords) {
    if (r.txHash) localByTx.set(r.txHash, r);
  }

  const events = rawEvents
    .map((ev) => {
      const decoded = decodeSacTransferEvent(ev, assetCodeByContract);
      const match = decoded.txHash ? localByTx.get(decoded.txHash) : null;
      return {
        ...decoded,
        matchedTollrail: Boolean(match),
        protocol: match?.protocol ?? null,
        route: match?.route ?? null,
      };
    })
    .sort((a, b) => (b.ledger || 0) - (a.ledger || 0));

  const eurcTransfers = events.filter((e) => e.assetCode === 'EURC').length;
  const xlmTransfers = events.filter((e) => e.assetCode === 'XLM').length;
  const matchedTollrailCount = events.filter((e) => e.matchedTollrail).length;

  return {
    network: 'stellar:testnet',
    rpcLedgerWindow: {
      oldestLedger,
      startLedger,
      latestLedger,
      lookbackLedgers: latestLedger - startLedger,
    },
    onChainCount: events.length,
    matchedTollrailCount,
    eurcTransfers,
    xlmTransfers,
    events: events.slice(0, limit),
    queriedAt: new Date().toISOString(),
  };
}
