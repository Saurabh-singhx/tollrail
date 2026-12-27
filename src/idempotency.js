// Persistent Idempotency-Key fulfillment store, credential replay guard & security counters.
// Guarantees:
// 1. Exact retry (same method + path + Idempotency-Key + matching payment credential fingerprint)
//    returns the cached 200 body + receipt headers with `X-Tollrail-Idempotent-Replay: true`
//    WITHOUT settling or charging a second time.
// 2. Reusing a settled payment credential on a different request or without a matching
//    Idempotency-Key fails closed with HTTP 409 REPLAY_DETECTED.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { IDEMPOTENCY_FILE } from './config.js';

export function fingerprintCredential(rawHeader) {
  return createHash('sha256').update(String(rawHeader || '')).digest('hex');
}

export function createIdempotencyStore(filePath = IDEMPOTENCY_FILE) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  let state = { byKey: {}, byCredential: {}, stats: { idempotentReplays: 0, blockedReplays: 0, keyConflicts: 0 } };
  const inFlightKeys = new Set();
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          byKey: parsed.byKey || {},
          byCredential: parsed.byCredential || {},
          stats: {
            idempotentReplays: Number(parsed.stats?.idempotentReplays || 0),
            blockedReplays: Number(parsed.stats?.blockedReplays || 0),
            keyConflicts: Number(parsed.stats?.keyConflicts || 0),
          },
        };
      }
    } catch {
      // Keep clean default state
    }
  }

  function persist() {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  function composeRouteKey(method, path) {
    return `${String(method || 'GET').toUpperCase()} ${path}`;
  }

  function normalizeIdemKey(idempotencyKey) {
    if (!idempotencyKey) return null;
    const trimmed = String(idempotencyKey).trim();
    return trimmed || null;
  }

  return {
    check({ method, path, idempotencyKey, credentialRaw }) {
      const credFp = credentialRaw ? fingerprintCredential(credentialRaw) : null;
      const rawKey = normalizeIdemKey(idempotencyKey);
      const routeKey = composeRouteKey(method, path);

      if (rawKey && state.byKey[rawKey]) {
        const saved = state.byKey[rawKey];
        if (saved.routeKey && saved.routeKey !== routeKey) {
          state.stats.keyConflicts += 1;
          persist();
          return {
            action: 'conflict_key',
            reason: 'Idempotency-Key was already fulfilled for a different route or query',
          };
        }
        // Fail closed: NEVER return cached paid response without a matching payment credential.
        if (!credFp) {
          return {
            action: 'missing_credential',
            reason: 'Matching payment credential is required to replay an Idempotency-Key response',
          };
        }
        if (saved.credentialFingerprint === credFp) {
          state.stats.idempotentReplays += 1;
          persist();
          return { action: 'replay_cached', record: saved };
        }
        state.stats.keyConflicts += 1;
        persist();
        return {
          action: 'conflict_key',
          reason: 'Idempotency-Key was already fulfilled with a different payment credential',
        };
      }

      if (rawKey && inFlightKeys.has(rawKey)) {
        state.stats.keyConflicts += 1;
        persist();
        return {
          action: 'in_flight',
          reason: 'An identical request with this Idempotency-Key is currently settling; retry shortly',
        };
      }

      if (credFp && state.byCredential[credFp]) {
        const used = state.byCredential[credFp];
        if (rawKey && used.idempotencyKey === rawKey && used.routeKey === routeKey) {
          state.stats.idempotentReplays += 1;
          persist();
          return { action: 'replay_cached', record: state.byKey[rawKey] };
        }
        state.stats.blockedReplays += 1;
        persist();
        return {
          action: 'conflict_replay',
          reason: 'Payment credential was already settled for a different request',
          previousTxHash: used.txHash ?? null,
        };
      }

      return { action: 'proceed' };
    },

    reserve(idempotencyKey) {
      const rawKey = normalizeIdemKey(idempotencyKey);
      if (!rawKey) return { ok: true, reservedKey: null };
      if (inFlightKeys.has(rawKey)) {
        state.stats.keyConflicts += 1;
        persist();
        return { ok: false, action: 'in_flight', reason: 'Idempotency-Key is already in flight' };
      }
      inFlightKeys.add(rawKey);
      return { ok: true, reservedKey: rawKey };
    },

    release(idempotencyKey) {
      const rawKey = normalizeIdemKey(idempotencyKey);
      if (rawKey) inFlightKeys.delete(rawKey);
    },

    save({ method, path, idempotencyKey, credentialRaw, status, headers, body, txHash }) {
      const credFp = credentialRaw ? fingerprintCredential(credentialRaw) : null;
      const rawKey = normalizeIdemKey(idempotencyKey);
      const routeKey = composeRouteKey(method, path);
      const record = {
        status,
        headers,
        body,
        txHash: txHash ?? null,
        credentialFingerprint: credFp,
        idempotencyKey: rawKey,
        routeKey,
        savedAt: new Date().toISOString(),
      };
      if (rawKey) {
        state.byKey[rawKey] = record;
        inFlightKeys.delete(rawKey);
      }
      if (credFp) {
        state.byCredential[credFp] = { idempotencyKey: rawKey, routeKey, txHash: txHash ?? null, savedAt: record.savedAt };
      }
      persist();
      return record;
    },

    counts: () => ({
      keys: Object.keys(state.byKey).length,
      credentials: Object.keys(state.byCredential).length,
      ...state.stats,
    }),
  };
}
