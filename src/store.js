// Unified append-only settlement indexer (JSONL) and replay-protection store for Tollrail.
// Stores both x402 v2 and MPP (pull & push) settlements in one normalized ledger.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import {
  DATA_DIR,
  EXPERT_TX_BASE,
  REPLAY_FILE,
  SETTLEMENTS_FILE,
  stroopsToDecimal,
} from './config.js';

function ensureParent(filePath) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export function computePayloadDigest(paymentPayload) {
  const canonical = JSON.stringify({
    x402Version: paymentPayload?.x402Version ?? 2,
    payload: paymentPayload?.payload ?? paymentPayload,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function createReplayStore(filePath = REPLAY_FILE) {
  ensureParent(filePath);
  let seen = new Map();
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        seen = new Map(Object.entries(parsed));
      }
    } catch {
      seen = new Map();
    }
  }

  function persist() {
    ensureParent(filePath);
    const obj = Object.fromEntries(seen.entries());
    writeFileSync(filePath, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  return {
    has: (digest) => seen.has(digest),
    get: (digest) => seen.get(digest) ?? null,
    record: (digest, meta) => {
      seen.set(digest, { ...meta, recordedAt: new Date().toISOString() });
      persist();
    },
    size: () => seen.size,
  };
}

export function appendSettlement(entry, filePath = SETTLEMENTS_FILE) {
  ensureParent(filePath);
  const amountStroops = String(entry.amountStroops ?? entry.amountAtomic ?? '0');
  const feeStroops = entry.feeStroops ?? entry.sponsoredFeeStroops ?? null;
  const route = entry.route ?? entry.endpoint ?? null;
  const assetContract = entry.assetContract ?? entry.assetContractId ?? null;
  const latencyMs = Number.isFinite(entry.latencyMs ?? entry.settlementLatencyMs)
    ? Math.round(entry.latencyMs ?? entry.settlementLatencyMs)
    : null;

  const record = {
    settledAt: entry.settledAt || new Date().toISOString(),
    protocol: entry.protocol || 'x402-v2',
    txHash: entry.txHash,
    explorerUrl: entry.txHash ? `${EXPERT_TX_BASE}${entry.txHash}` : null,
    network: entry.network || 'stellar:testnet',
    ledger: entry.ledger ?? null,
    assetCode: entry.assetCode || 'UNKNOWN',
    assetContract,
    amountStroops,
    amountDecimal: stroopsToDecimal(amountStroops),
    feeStroops: feeStroops != null ? String(feeStroops) : null,
    feeXlm: feeStroops != null ? stroopsToDecimal(feeStroops) : null,
    payer: entry.payer || null,
    payee: entry.payee || null,
    route,
    latencyMs,
    idempotencyKey: entry.idempotencyKey || null,
  };
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

export function readSettlements(filePath = SETTLEMENTS_FILE) {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const r = JSON.parse(trimmed);
      // Normalize legacy fields if reading older rows
      out.push({
        ...r,
        protocol: r.protocol || 'x402-v2',
        amountStroops: r.amountStroops ?? r.amountAtomic ?? '0',
        feeStroops: r.feeStroops ?? r.sponsoredFeeStroops ?? null,
        feeXlm: r.feeXlm ?? r.sponsoredFeeXlm ?? null,
        assetContract: r.assetContract ?? r.assetContractId ?? null,
        route: r.route ?? r.endpoint ?? null,
        latencyMs: r.latencyMs ?? r.settlementLatencyMs ?? null,
      });
    } catch {
      // Skip malformed partial lines gracefully.
    }
  }
  return out;
}

export function summarizeSettlements(records) {
  const byAsset = {};
  const byProtocol = {};
  const byRoute = {};
  const payers = new Set();
  const latencies = [];
  let totalFeeStroops = 0n;

  for (const r of records) {
    const code = r.assetCode || 'UNKNOWN';
    if (!byAsset[code]) {
      byAsset[code] = { count: 0, volumeStroops: 0n, contractId: r.assetContract || null };
    }
    byAsset[code].count += 1;
    byAsset[code].volumeStroops += BigInt(String(r.amountStroops || '0'));

    const proto = r.protocol || 'x402-v2';
    byProtocol[proto] = (byProtocol[proto] || 0) + 1;

    if (r.route) byRoute[r.route] = (byRoute[r.route] || 0) + 1;
    if (r.payer) payers.add(r.payer);
    if (Number.isFinite(r.latencyMs)) latencies.push(r.latencyMs);
    if (r.feeStroops != null && /^\d+$/.test(String(r.feeStroops))) {
      totalFeeStroops += BigInt(String(r.feeStroops));
    }
  }

  const assetSummary = {};
  for (const [code, info] of Object.entries(byAsset)) {
    assetSummary[code] = {
      count: info.count,
      contractId: info.contractId,
      volumeStroops: info.volumeStroops.toString(),
      volumeDecimal: stroopsToDecimal(info.volumeStroops),
    };
  }

  latencies.sort((a, b) => a - b);
  const medianLatencyMs =
    latencies.length === 0
      ? null
      : latencies.length % 2 === 1
        ? latencies[(latencies.length - 1) / 2]
        : Math.round((latencies[latencies.length / 2 - 1] + latencies[latencies.length / 2]) / 2);

  return {
    totalSettlements: records.length,
    uniquePayers: payers.size,
    assets: assetSummary,
    protocols: byProtocol,
    routes: byRoute,
    medianLatencyMs,
    totalFeeStroops: totalFeeStroops.toString(),
    totalFeeXlm: stroopsToDecimal(totalFeeStroops),
    latestSettledAt: records.length > 0 ? records[records.length - 1].settledAt : null,
  };
}

export function ensureDataDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}
