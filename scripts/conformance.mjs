// Tollrail Fail-Closed Safety Conformance Suite (`npm run conformance`).
// Executes deterministic wallet-guard, pre-sign auth-entry, idempotency & replay vectors
// with ZERO network spend and prints a scannable pass/fail table.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NATIVE_XLM_SAC, STELLAR_TESTNET_CAIP2 } from '../src/config.js';
import { createIdempotencyStore } from '../src/idempotency.js';
import {
  WalletGuardError,
  assertSafeChallenge,
  assertSafeSorobanAuthEntries,
} from '../src/wallet_guard.js';

const MERCHANT = 'GBW7XP5L7EKZFPUU4246MCSPUOOTNKFOQ3JHW2CS2C337SY7WJLXZGMM';
const ATTACKER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const EURC_MOCK = 'CDP4X4PMOLNG4PFFWZNAK7T4RNLBC6TEPLWJJWLZJAP3O352KXY6JRBC';

const results = [];
function vector(id, title, fn) {
  try {
    fn();
    results.push({ id, title, status: 'PASS' });
  } catch (err) {
    results.push({ id, title, status: 'FAIL', error: err.message });
  }
}

function expectGuardCode(fn, expectedCode) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof WalletGuardError, `Expected WalletGuardError(${expectedCode}), got ${caught}`);
  assert.equal(caught.code, expectedCode, `Expected code ${expectedCode}, got ${caught.code}`);
}

const tmpDir = mkdtempSync(join(tmpdir(), 'tollrail-conformance-'));
try {
  vector('C01', 'Safe Testnet challenge passes guard', () => {
    const out = assertSafeChallenge({
      network: STELLAR_TESTNET_CAIP2,
      assetContract: EURC_MOCK,
      allowedAssets: [EURC_MOCK, NATIVE_XLM_SAC],
      payTo: MERCHANT,
      expectedPayTo: MERCHANT,
      amountAtomic: '100000',
      maxSpendDecimal: '0.50',
      expirationLedger: 6500100,
      latestLedger: 6500000,
    });
    assert.equal(out.ok, true);
  });

  vector('C02', 'Mainnet (stellar:pubnet) blocked fail-closed by default', () => {
    expectGuardCode(
      () => assertSafeChallenge({ network: 'stellar:pubnet', amountAtomic: '100000', maxSpendDecimal: '0.50' }),
      'MAINNET_BLOCKED',
    );
  });

  vector('C03', 'Mainnet permitted only when allowMainnet=true', () => {
    const out = assertSafeChallenge({ network: 'stellar:pubnet', amountAtomic: '100000', maxSpendDecimal: '0.50', allowMainnet: true });
    assert.equal(out.ok, true);
  });

  vector('C04', 'Unlisted asset contract blocked before signing', () => {
    expectGuardCode(
      () => assertSafeChallenge({
        network: STELLAR_TESTNET_CAIP2,
        assetContract: 'CBAD0000000000000000000000000000000000000000000000000000',
        allowedAssets: [EURC_MOCK, NATIVE_XLM_SAC],
        amountAtomic: '100000',
      }),
      'ASSET_NOT_ALLOWED',
    );
  });

  vector('C05', 'Tampered recipient address blocked before signing', () => {
    expectGuardCode(
      () => assertSafeChallenge({
        network: STELLAR_TESTNET_CAIP2,
        payTo: ATTACKER,
        expectedPayTo: MERCHANT,
        amountAtomic: '100000',
      }),
      'RECIPIENT_MISMATCH',
    );
  });

  vector('C06', 'Spend-cap exceeded blocked before signing', () => {
    expectGuardCode(
      () => assertSafeChallenge({
        network: STELLAR_TESTNET_CAIP2,
        amountAtomic: '6000000',
        maxSpendDecimal: '0.50',
      }),
      'SPEND_CAP_EXCEEDED',
    );
  });

  vector('C07', 'Non-positive amount (0 stroops) blocked', () => {
    expectGuardCode(
      () => assertSafeChallenge({ network: STELLAR_TESTNET_CAIP2, amountAtomic: '0' }),
      'NON_POSITIVE_AMOUNT',
    );
  });

  vector('C08', 'Expired Soroban ledger window blocked', () => {
    expectGuardCode(
      () => assertSafeChallenge({
        network: STELLAR_TESTNET_CAIP2,
        amountAtomic: '100000',
        expirationLedger: 6500000,
        latestLedger: 6500001,
      }),
      'EXPIRED_LEDGER',
    );
  });

  vector('C09', 'Hidden nested Soroban sub-invocation blocked', () => {
    expectGuardCode(
      () => assertSafeSorobanAuthEntries([
        {
          rootInvocation: {
            contractId: EURC_MOCK,
            functionName: 'transfer',
            subInvocations: [{ contractId: 'CEVIL', functionName: 'approve' }],
          },
        },
      ], { expectedContract: EURC_MOCK, expectedFunction: 'transfer' }),
      'HIDDEN_SUB_INVOCATION',
    );
  });

  vector('C10', 'Unexpected contract target in auth entry blocked', () => {
    expectGuardCode(
      () => assertSafeSorobanAuthEntries([
        {
          rootInvocation: {
            contractId: 'CEVIL000000000000000000000000000000000000000000000000000',
            functionName: 'transfer',
            subInvocations: [],
          },
        },
      ], { expectedContract: EURC_MOCK, expectedFunction: 'transfer' }),
      'CONTRACT_MISMATCH',
    );
  });

  vector('C11', 'Cross-route Idempotency-Key reuse returns conflict_key (409)', () => {
    const store = createIdempotencyStore(join(tmpDir, 'idem.json'));
    store.save({
      method: 'GET',
      path: '/api/v1/network/fees',
      idempotencyKey: 'idem-c11',
      credentialRaw: 'CRED_A',
      status: 200,
      headers: {},
      body: '{}',
      txHash: 'a'.repeat(64),
    });
    const check = store.check({
      method: 'GET',
      path: '/api/v1/asset/X/inspect',
      idempotencyKey: 'idem-c11',
      credentialRaw: 'CRED_B',
    });
    assert.equal(check.action, 'conflict_key');
  });

  vector('C12', 'Cross-request credential replay returns conflict_replay (409)', () => {
    const store = createIdempotencyStore(join(tmpDir, 'idem2.json'));
    store.save({
      method: 'GET',
      path: '/api/v1/network/fees',
      idempotencyKey: 'idem-c12-a',
      credentialRaw: 'CRED_REUSED',
      status: 200,
      headers: {},
      body: '{}',
      txHash: 'b'.repeat(64),
    });
    const check = store.check({
      method: 'GET',
      path: '/api/v1/asset/X/inspect',
      idempotencyKey: 'idem-c12-b',
      credentialRaw: 'CRED_REUSED',
    });
    assert.equal(check.action, 'conflict_replay');
  });
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

console.log('=== Tollrail Fail-Closed Safety Conformance Suite ===');
for (const r of results) {
  console.log(`${r.status === 'PASS' ? 'PASS' : 'FAIL'} [${r.id}] ${r.title}${r.error ? ` — ${r.error}` : ''}`);
}
const passed = results.filter((r) => r.status === 'PASS').length;
const failed = results.length - passed;
console.log(`\nCONFORMANCE SUMMARY: ${passed} / ${results.length} safety vectors passed.`);
if (failed > 0) process.exitCode = 1;
