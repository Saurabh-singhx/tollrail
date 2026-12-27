// Tollrail Phase 4 Hardened Test Suite (51 unit, security, adversarial, plugin, RFC 9457, wallet guard, MCP v2, MPP channel, getEvents, Playground & LIVE Stellar Testnet E2E tests).
// Covers: x402 v2 (EURC SAC + Native XLM SAC), MPP Pull (fee-sponsored), MPP Push (client-broadcast hash),
// Reverse Proxy + SSRF guard + upstream 5xx protection, Idempotency-Key caching, Replay 409,
// Protocol 30 CAP-84 W-muxed contract decoding, official MCP v2 stdio server (5 tools),
// live Soroban getEvents SAC reconciliation, localhost-only Playground API, and static UI checks.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MuxedAccount, StrKey } from '@stellar/stellar-sdk';
import { NATIVE_XLM_SAC, PROJECT_ROOT, decimalToStroops, stroopsToDecimal } from '../src/config.js';
import { createIdempotencyStore } from '../src/idempotency.js';
import { detectMppCredentialMode } from '../src/mpp_bridge.js';
import { deployPaymentChannel } from '../src/channel.js';
import { createMppChannelCredential, decodeMppReceipt } from '../src/mpp_bridge.js';
import { decodeSacTransferEvent, extractAmountFromValueJson } from '../src/onchain_indexer.js';
import { buildUpstreamUrl, isUpstreamAllowed, matchProxyRoute } from '../src/proxy.js';
import { decodeStellarAddress, verifyTransactionOnChain } from '../src/stellar_client.js';
import {
  appendSettlement,
  computePayloadDigest,
  createReplayStore,
  readSettlements,
  summarizeSettlements,
} from '../src/store.js';
import {
  checkSpendPolicy,
  chooseProtocol,
  isHostAllowed,
  payEndpoint,
  recordSpend,
  selectAcceptOption,
} from '../src/cli.js';
import { runBootstrap } from '../src/bootstrap.js';
import { createFacilitatorApp } from '../src/facilitator.js';
import { createApiApp } from '../src/server.js';

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS [${Date.now() - t0}ms] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: String(err?.message || err) });
    console.error(`FAIL [${Date.now() - t0}ms] ${name}: ${err?.message || err}`);
  }
}

function listenRandom(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

const tmpDir = mkdtempSync(join(tmpdir(), 'tollrail-test-'));
let liveEvidence = null;

try {
  // ---- UNIT & SECURITY TESTS (15) ----
  await test('unit 01: decimalToStroops exact conversion', () => {
    assert.equal(decimalToStroops('0.01'), '100000');
    assert.equal(decimalToStroops('0.05'), '500000');
    assert.equal(decimalToStroops('500'), '5000000000');
    assert.equal(decimalToStroops('0.0000001'), '1');
  });

  await test('unit 02: decimalToStroops rejects invalid/excess precision', () => {
    assert.throws(() => decimalToStroops('0.00000001'), /exceeds 7 decimals/);
    assert.throws(() => decimalToStroops('-1'), /Invalid decimal/);
    assert.throws(() => decimalToStroops('abc'), /Invalid decimal/);
  });

  await test('unit 03: stroopsToDecimal exact formatting', () => {
    assert.equal(stroopsToDecimal('100000'), '0.01');
    assert.equal(stroopsToDecimal('5000000000'), '500');
    assert.equal(stroopsToDecimal('0'), '0');
    assert.equal(stroopsToDecimal('1'), '0.0000001');
  });

  await test('unit 04: multi-asset accepts[] selection', () => {
    const accepts = [
      { asset: 'CEURC', amount: '100000', extra: { assetCode: 'EURC' } },
      { asset: NATIVE_XLM_SAC, amount: '500000', extra: { assetCode: 'XLM' } },
    ];
    assert.equal(selectAcceptOption(accepts, 'XLM')?.asset, NATIVE_XLM_SAC);
    assert.equal(selectAcceptOption(accepts, 'eurc')?.asset, 'CEURC');
    assert.equal(selectAcceptOption(accepts, 'USDC'), null);
  });

  await test('unit 05: protocol auto-negotiation', () => {
    assert.equal(chooseProtocol({ protocol: 'auto', hasX402: true, hasMpp: true, preferredAsset: 'EURC' }), 'x402-v2');
    assert.equal(chooseProtocol({ protocol: 'auto', hasX402: false, hasMpp: true }), 'mpp-pull');
    assert.equal(chooseProtocol({ protocol: 'mpp-pull', hasX402: true, hasMpp: true }), 'mpp-pull');
    assert.equal(chooseProtocol({ protocol: 'mpp-push', hasX402: true, hasMpp: true }), 'mpp-push');
    assert.throws(() => chooseProtocol({ protocol: 'mpp-pull', hasX402: true, hasMpp: false }), /did not advertise/);
    assert.throws(() => chooseProtocol({ protocol: 'x402', hasX402: false, hasMpp: true }), /did not advertise/);
  });

  await test('unit 06: host allowlist & localhost/127.0.0.1 equivalence', () => {
    assert.equal(isHostAllowed('http://127.0.0.1:4020/api/v1/network/fees', ['localhost']), true);
    assert.equal(isHostAllowed('http://localhost:4020/api/v1/network/fees', ['127.0.0.1']), true);
    assert.equal(isHostAllowed('https://attacker.example/api', ['localhost']), false);
    assert.equal(isHostAllowed('https://any.example', []), true);
  });

  await test('unit 07: per-call --max-spend rejection', () => {
    assert.throws(
      () => checkSpendPolicy({ amountAtomic: '600000', assetCode: 'EURC', maxSpendDecimal: '0.05' }),
      /Spend cap blocked/,
    );
  });

  await test('unit 08: daily budget cumulative rejection', () => {
    const lf = join(tmpDir, 'spend.json');
    recordSpend('EURC', '400000', { filePath: lf, dayKey: '2026-12-26' });
    assert.throws(
      () => checkSpendPolicy({ amountAtomic: '200000', assetCode: 'EURC', dailyLimitDecimal: '0.05', ledgerFile: lf, dayKey: '2026-12-26' }),
      /Daily budget blocked/,
    );
  });

  await test('unit 09: persistent replay store across restarts', () => {
    const rf = join(tmpDir, 'replay.json');
    const r1 = createReplayStore(rf);
    const d = computePayloadDigest({ x402Version: 2, payload: { nonce: 'xyz' } });
    assert.equal(r1.has(d), false);
    r1.record(d, { txHash: 'deadbeef' });
    const r2 = createReplayStore(rf);
    assert.equal(r2.has(d), true);
    assert.equal(r2.get(d).txHash, 'deadbeef');
  });

  await test('unit 10: idempotency store caches exact retry & rejects cross-request replay', () => {
    const idf = join(tmpDir, 'idempotency.json');
    const store = createIdempotencyStore(idf);
    store.save({
      method: 'GET',
      path: '/api/v1/network/fees',
      idempotencyKey: 'k1',
      credentialRaw: 'SIG_ABC',
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: '{"ok":true}',
      txHash: 'a'.repeat(64),
    });
    const exact = store.check({ method: 'GET', path: '/api/v1/network/fees', idempotencyKey: 'k1', credentialRaw: 'SIG_ABC' });
    assert.equal(exact.action, 'replay_cached');
    const cross = store.check({ method: 'GET', path: '/api/v1/other', idempotencyKey: 'k2', credentialRaw: 'SIG_ABC' });
    assert.equal(cross.action, 'conflict_replay');
    const mismatch = store.check({ method: 'GET', path: '/api/v1/network/fees', idempotencyKey: 'k1', credentialRaw: 'SIG_OTHER' });
    assert.equal(mismatch.action, 'conflict_key');
  });

  await test('unit 11: reverse proxy route matching & prefix stripping', () => {
    const routes = [{ pathPrefix: '/proxy/demo', upstreamUrl: 'http://127.0.0.1:9999/v1', methods: ['GET'], stripPrefix: true }];
    const hit = matchProxyRoute('GET', '/proxy/demo/items', routes);
    assert.ok(hit);
    assert.equal(matchProxyRoute('POST', '/proxy/demo/items', routes), null);
    assert.equal(buildUpstreamUrl(hit, new URL('http://127.0.0.1:4020/proxy/demo/items?a=1')), 'http://127.0.0.1:9999/v1/items?a=1');
  });

  await test('unit 12: reverse proxy SSRF allowlist & protocol guard', () => {
    assert.equal(isUpstreamAllowed('https://horizon-testnet.stellar.org/ledgers', ['horizon-testnet.stellar.org']), true);
    assert.equal(isUpstreamAllowed('http://169.254.169.254/latest/meta-data', ['horizon-testnet.stellar.org']), false);
    assert.equal(isUpstreamAllowed('file:///etc/passwd', ['localhost']), false);
  });

  await test('unit 13: Protocol 30 CAP-84 W-muxed contract & M-muxed account decoding', async () => {
    const contractHash = StrKey.decodeContract(NATIVE_XLM_SAC);
    const idBuf = Buffer.alloc(8);
    idBuf.writeBigUInt64BE(424242n, 0);
    const wAddr = StrKey.encodeMuxedContract(Buffer.concat([contractHash, idBuf]));
    assert.ok(wAddr.startsWith('W'));

    const decodedW = await decodeStellarAddress(wAddr);
    assert.equal(decodedW.kind, 'muxed_contract_cap84');
    assert.equal(decodedW.baseAddress, NATIVE_XLM_SAC);
    assert.equal(decodedW.muxedId, '424242');

    const wallets = await runBootstrap({ logger: () => {} });
    const mux = new MuxedAccount({ accountId: () => wallets.accounts.buyer.publicKey, sequenceNumber: () => '1', incrementSequenceNumber: () => {} }, '777');
    const decodedM = await decodeStellarAddress(mux.accountId());
    assert.equal(decodedM.kind, 'muxed_account');
    assert.equal(decodedM.baseAddress, wallets.accounts.buyer.publicKey);
    assert.equal(decodedM.muxedId, '777');

    await assert.rejects(() => decodeStellarAddress('NOT_A_STELLAR_ADDR'), /Invalid Stellar address/);
  });

  await test('unit 14: unified multi-protocol indexer aggregation', () => {
    const sf = join(tmpDir, 'unit-settlements.jsonl');
    appendSettlement({ protocol: 'x402-v2', txHash: '1'.repeat(64), assetCode: 'EURC', assetContract: 'CE', amountStroops: '100000', feeStroops: '1000', payer: 'G1', route: '/fees', latencyMs: 2000 }, sf);
    appendSettlement({ protocol: 'mpp-pull', txHash: '2'.repeat(64), assetCode: 'XLM', assetContract: NATIVE_XLM_SAC, amountStroops: '500000', feeStroops: '1200', payer: 'G2', route: '/fees', latencyMs: 3000 }, sf);
    appendSettlement({ protocol: 'mpp-push', txHash: '3'.repeat(64), assetCode: 'XLM', assetContract: NATIVE_XLM_SAC, amountStroops: '500000', feeStroops: '800', payer: 'G3', route: '/proxy', latencyMs: 2500 }, sf);
    const sum = summarizeSettlements(readSettlements(sf));
    assert.equal(sum.totalSettlements, 3);
    assert.equal(sum.protocols['x402-v2'], 1);
    assert.equal(sum.protocols['mpp-pull'], 1);
    assert.equal(sum.protocols['mpp-push'], 1);
    assert.equal(sum.assets.EURC.volumeDecimal, '0.01');
    assert.equal(sum.assets.XLM.volumeDecimal, '0.1');
    assert.equal(sum.medianLatencyMs, 2500);
    assert.equal(sum.totalFeeStroops, '3000');
  });

  await test('unit 15: MPP credential mode detection (pull vs push)', () => {
    const pullTok = Buffer.from(JSON.stringify({ payload: { type: 'transaction', transaction: 'AAAA' } })).toString('base64url');
    const pushHashTok = Buffer.from(JSON.stringify({ payload: { type: 'hash', hash: 'a'.repeat(64) } })).toString('base64url');
    const pushSigTok = Buffer.from(JSON.stringify({ payload: { type: 'signedHash', hash: 'a'.repeat(64), sourceSignature: 'sig' } })).toString('base64url');
    assert.equal(detectMppCredentialMode(`Payment ${pullTok}`), 'pull');
    assert.equal(detectMppCredentialMode(`Payment ${pushHashTok}`), 'push');
    assert.equal(detectMppCredentialMode(`Payment ${pushSigTok}`), 'push');
  });

  await test('unit 16: extractAmountFromValueJson handles flat i128, map+to_muxed_id, and hi/lo', () => {
    assert.equal(extractAmountFromValueJson({ i128: '100000' }), '100000');
    assert.equal(
      extractAmountFromValueJson({
        map: [
          { key: { symbol: 'amount' }, val: { i128: '500000' } },
          { key: { symbol: 'to_muxed_id' }, val: { u64: '2026' } },
        ],
      }),
      '500000',
    );
    assert.equal(extractAmountFromValueJson({ i128: { hi: '1', lo: '5' } }), ((1n << 64n) + 5n).toString());
    assert.equal(extractAmountFromValueJson(null), '0');
  });

  await test('unit 17: decodeSacTransferEvent parses topics, assetCode, and decimal amount', () => {
    const raw = {
      id: '0001-0',
      contractId: 'CEURC_MOCK',
      txHash: 'b'.repeat(64),
      ledger: 6445800,
      ledgerClosedAt: '2026-12-26T02:00:00Z',
      topicJson: [{ symbol: 'transfer' }, { address: 'GFROM' }, { address: 'GTO' }, { string: 'EURC:GISS' }],
      valueJson: { i128: '200000' },
    };
    const decoded = decodeSacTransferEvent(raw, { CEURC_MOCK: 'EURC' });
    assert.equal(decoded.assetCode, 'EURC');
    assert.equal(decoded.from, 'GFROM');
    assert.equal(decoded.to, 'GTO');
    assert.equal(decoded.amountDecimal, '0.02');
    assert.equal(decoded.ledger, 6445800);
    assert.ok(decoded.explorerUrl.endsWith('b'.repeat(64)));
  });

  await test('unit 18: idempotency store counts() persists replay/conflict metrics', () => {
    const idf = join(tmpDir, 'idem-stats.json');
    const s1 = createIdempotencyStore(idf);
    s1.save({
      method: 'GET',
      path: '/api/v1/network/fees',
      idempotencyKey: 'stat-k1',
      credentialRaw: 'CRED_1',
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      txHash: 'c'.repeat(64),
    });
    assert.equal(s1.check({ method: 'GET', path: '/api/v1/network/fees', idempotencyKey: 'stat-k1', credentialRaw: 'CRED_1' }).action, 'replay_cached');
    assert.equal(s1.check({ method: 'GET', path: '/api/v1/other', idempotencyKey: 'stat-k2', credentialRaw: 'CRED_1' }).action, 'conflict_replay');
    assert.equal(s1.check({ method: 'GET', path: '/api/v1/network/fees', idempotencyKey: 'stat-k1', credentialRaw: 'CRED_2' }).action, 'conflict_key');
    const s2 = createIdempotencyStore(idf);
    const counts = s2.counts();
    assert.equal(counts.idempotentReplays, 1);
    assert.equal(counts.blockedReplays, 1);
    assert.equal(counts.keyConflicts, 1);
  });

  // ---- LIVE STELLAR TESTNET E2E SUITE (all 5 real payment/proxy paths + replay/idempotency/5xx) ----
  const wallets = await runBootstrap({ logger: () => {} });
  const settlementsFile = join(tmpDir, 'live-settlements.jsonl');
  const replayFile = join(tmpDir, 'live-replay.json');
  const mppReplayFile = join(tmpDir, 'live-mpp-replay.json');
  const idempotencyFile = join(tmpDir, 'live-idempotency.json');
  const spendLedgerFile = join(tmpDir, 'live-spend.json');

  // Local test upstream service for Reverse Proxy E2E (1 healthy route + 1 slow route + 1 simulated 500 route)
  let upstreamHits = 0;
  const upstreamServer = http.createServer((req, res) => {
    upstreamHits += 1;
    if (req.url?.startsWith('/slow')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ service: 'mock-upstream-slow', ok: true }));
      }, 350);
      return;
    }
    if (req.url?.startsWith('/boom')) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated upstream outage' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ service: 'mock-upstream-for-proxy-test', path: req.url, ts: Date.now() }));
  });
  const upstreamPort = await listenRandom(upstreamServer);

  const proxyConfig = {
    allowedUpstreamHosts: ['127.0.0.1'],
    routes: [
      {
        pathPrefix: '/proxy/demo',
        upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
        methods: ['GET'],
        stripPrefix: true,
        prices: { EURC: '0.01', XLM: '0.05' },
        description: 'Live E2E reverse proxy target',
      },
    ],
  };

  const facApp = createFacilitatorApp({ wallets, settlementsFile, replayFile });
  const facPort = await listenRandom(facApp.server);
  const facUrl = `http://127.0.0.1:${facPort}`;

  const apiApp = await createApiApp({
    wallets,
    facilitatorUrl: facUrl,
    settlementsFile,
    mppReplayFile,
    idempotencyFile,
    proxyConfig,
  });
  const apiPort = await listenRandom(apiApp.server);
  const apiUrl = `http://127.0.0.1:${apiPort}`;

  const txs = {};
  try {
    await test('live 16: dual HTTP 402 advertises BOTH PAYMENT-REQUIRED and WWW-Authenticate: Payment', async () => {
      const dry = await payEndpoint(`${apiUrl}/api/v1/network/fees`, { dryRun: true, wallets });
      assert.equal(dry.status, 402);
      assert.ok(dry.x402Options.some((o) => o.assetCode === 'EURC'));
      assert.ok(dry.x402Options.some((o) => o.assetCode === 'XLM'));
      assert.ok(dry.mppChallenge?.assetCode === 'XLM');
    });

    await test('live 17: x402 v2 gasless EURC SAC payment -> /api/v1/network/fees', async () => {
      const res = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
        protocol: 'x402',
        asset: 'EURC',
        maxSpend: '0.10',
        allowHosts: ['127.0.0.1'],
        idempotencyKey: 'e2e-x402-eurc-1',
        wallets,
        ledgerFile: spendLedgerFile,
      });
      assert.equal(res.paid, true);
      assert.equal(res.protocol, 'x402-v2');
      assert.equal(res.assetCode, 'EURC');
      assert.equal(res.data?.protocolVersion, 30);
      assert.equal(res.data?.protocolCodename, 'Bell');
      const v = await verifyTransactionOnChain(res.txHash);
      assert.equal(v.confirmed, true);
      txs.x402_eurc = { txHash: res.txHash, ledger: v.ledger, feeStroops: v.feeChargedStroops };

      // Idempotent retry using SAME Idempotency-Key + SAME credential -> cached 200, NO second charge!
      const retry = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { 'PAYMENT-SIGNATURE': res.paymentSigHeader, 'Idempotency-Key': 'e2e-x402-eurc-1' },
      });
      assert.equal(retry.status, 200);
      assert.equal(retry.headers.get('x-tollrail-idempotent-replay'), 'true');

      // Cross-request replay using SAME credential on DIFFERENT path -> HTTP 409 REPLAY_DETECTED!
      const replay = await fetch(`${apiUrl}/api/v1/asset/${NATIVE_XLM_SAC}/inspect`, {
        headers: { 'PAYMENT-SIGNATURE': res.paymentSigHeader, 'Idempotency-Key': 'e2e-different-key' },
      });
      assert.equal(replay.status, 409);
      const replayJson = await replay.json();
      assert.equal(replayJson.error, 'REPLAY_DETECTED');
    });

    await test('live 18: x402 v2 gasless Native XLM SAC payment -> /api/v1/asset/<EURC_SAC>/inspect', async () => {
      const res = await payEndpoint(`${apiUrl}/api/v1/asset/${wallets.assets.EURC.contractId}/inspect`, {
        protocol: 'x402',
        asset: 'XLM',
        maxSpend: '0.20',
        allowHosts: ['127.0.0.1'],
        wallets,
        ledgerFile: spendLedgerFile,
      });
      assert.equal(res.paid, true);
      assert.equal(res.assetCode, 'XLM');
      assert.equal(res.data?.isStellarAssetContract, true);
      const v = await verifyTransactionOnChain(res.txHash);
      assert.equal(v.confirmed, true);
      txs.x402_xlm = { txHash: res.txHash, ledger: v.ledger, feeStroops: v.feeChargedStroops };
    });

    await test('live 19: MPP @stellar/mpp Pull (fee-sponsored) -> /api/v1/network/fees', async () => {
      const res = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
        protocol: 'mpp-pull',
        asset: 'XLM',
        maxSpend: '0.20',
        allowHosts: ['127.0.0.1'],
        idempotencyKey: 'e2e-mpp-pull-1',
        wallets,
        ledgerFile: spendLedgerFile,
      });
      assert.equal(res.paid, true);
      assert.equal(res.protocol, 'mpp-pull');
      assert.equal(res.data?.protocolVersion, 30);
      assert.ok(res.txHash, 'Expected real txHash in MPP receipt');
      const v = await verifyTransactionOnChain(res.txHash);
      assert.equal(v.confirmed, true);
      txs.mpp_pull = { txHash: res.txHash, ledger: v.ledger, feeStroops: v.feeChargedStroops };
    });

    await test('live 20: MPP @stellar/mpp Push (client-broadcast hash) -> CAP-84 W-muxed forensics', async () => {
      const contractHash = StrKey.decodeContract(wallets.assets.EURC.contractId);
      const idBuf = Buffer.alloc(8);
      idBuf.writeBigUInt64BE(2026n, 0);
      const wAddr = StrKey.encodeMuxedContract(Buffer.concat([contractHash, idBuf]));

      const res = await payEndpoint(`${apiUrl}/api/v1/account/${wAddr}/forensics`, {
        protocol: 'mpp-push',
        asset: 'XLM',
        maxSpend: '0.20',
        allowHosts: ['127.0.0.1'],
        wallets,
        ledgerFile: spendLedgerFile,
      });
      assert.equal(res.paid, true);
      assert.equal(res.protocol, 'mpp-push');
      assert.equal(res.data?.addressKind, 'muxed_contract_cap84');
      assert.equal(res.data?.muxedId, '2026');
      assert.equal(res.data?.underlyingContractId, wallets.assets.EURC.contractId);
      assert.ok(res.txHash, 'Expected real txHash in MPP push receipt');
      const v = await verifyTransactionOnChain(res.txHash);
      assert.equal(v.confirmed, true);
      txs.mpp_push = { txHash: res.txHash, ledger: v.ledger, feeStroops: v.feeChargedStroops };
    });

    await test('live 21: Reverse Proxy paid call + upstream 500 does NOT charge buyer', async () => {
      const okRes = await payEndpoint(`${apiUrl}/proxy/demo/hello?foo=bar`, {
        protocol: 'x402',
        asset: 'EURC',
        maxSpend: '0.10',
        allowHosts: ['127.0.0.1'],
        wallets,
        ledgerFile: spendLedgerFile,
      });
      assert.equal(okRes.paid, true);
      assert.equal(okRes.data?.service, 'mock-upstream-for-proxy-test');
      const v = await verifyTransactionOnChain(okRes.txHash);
      assert.equal(v.confirmed, true);
      txs.reverse_proxy_eurc = { txHash: okRes.txHash, ledger: v.ledger, feeStroops: v.feeChargedStroops };

      // Upstream 500 returns 502 with charged: false
      await assert.rejects(
        () => payEndpoint(`${apiUrl}/proxy/demo/boom`, { protocol: 'x402', asset: 'EURC', maxSpend: '0.10', wallets, ledgerFile: spendLedgerFile }),
        /502.*charged.*false/,
      );
    });

    await test('live 22: facilitator rejects unlisted asset & unified indexer matches all 5 settlements', async () => {
      const bad = await fetch(`${facUrl}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentPayload: {}, paymentRequirements: { asset: 'CBAD0000000000000000000000000000000000000000000000000000' } }),
      }).then((r) => r.json());
      assert.equal(bad.isValid, false);

      const sum = await fetch(`${apiUrl}/api/index/summary`).then((r) => r.json());
      assert.equal(sum.totalSettlements, 5);
      assert.equal(sum.protocols['x402-v2'], 3);
      assert.equal(sum.protocols['mpp-pull'], 1);
      assert.equal(sum.protocols['mpp-push'], 1);
      assert.equal(sum.assets.EURC.count, 2);
      assert.equal(sum.assets.XLM.count, 3);
      liveEvidence = { eurcSac: wallets.assets.EURC.contractId, txs };
    });

    await test('live 23: MCP v2 stdio handshake, tools/list (5 tools), decode_address & inspect_402', async () => {
      const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin/tollrail-mcp.js')], {
        env: { ...process.env, TOLLRAIL_API_URL: apiUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdoutBuf = '';
      let stderrBuf = '';
      let nonJsonLines = 0;
      const pending = new Map();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const { resolve, timer } = pending.get(msg.id);
              clearTimeout(timer);
              pending.delete(msg.id);
              resolve(msg);
            }
          } catch {
            nonJsonLines += 1;
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderrBuf += d; });

      const sendRpc = (id, method, params = {}) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP RPC timeout for ${method} (stderr: ${stderrBuf.slice(0, 200)})`));
        }, 30_000);
        pending.set(id, { resolve, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

      try {
        const init = await sendRpc(1, 'initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'tollrail-test', version: '1.0.0' },
        });
        assert.equal(init.result?.serverInfo?.name, 'tollrail');
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        const list = await sendRpc(2, 'tools/list', {});
        const names = (list.result?.tools || []).map((t) => t.name).sort();
        assert.deepEqual(names, [
          'tollrail_decode_address',
          'tollrail_indexer_stats',
          'tollrail_inspect_402',
          'tollrail_network_fees',
          'tollrail_pay_and_fetch',
        ]);

        const health = await fetch(`${apiUrl}/health`).then((r) => r.json());
        assert.ok(health.sampleMuxedContractW?.startsWith('W'));
        const decRes = await sendRpc(3, 'tools/call', {
          name: 'tollrail_decode_address',
          arguments: { address: health.sampleMuxedContractW, includeForensics: false },
        });
        const decObj = JSON.parse(decRes.result.content[0].text);
        assert.equal(decObj.kind, 'muxed_contract_cap84');
        assert.equal(decObj.muxedId, '2026');

        const inspRes = await sendRpc(4, 'tools/call', {
          name: 'tollrail_inspect_402',
          arguments: { url: `${apiUrl}/api/v1/network/fees` },
        });
        const inspObj = JSON.parse(inspRes.result.content[0].text);
        assert.equal(inspObj.status, 402);
        assert.ok(inspObj.x402Options?.length >= 2);
        assert.equal(inspObj.mppChallenge?.assetCode, 'XLM');

        assert.equal(nonJsonLines, 0, 'MCP stdout must contain strictly JSON-RPC frames');
      } finally {
        child.kill('SIGTERM');
      }
    });

    await test('live 24: MCP v2 live tool tollrail_pay_and_fetch settles EURC SAC on Testnet', async () => {
      const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin/tollrail-mcp.js')], {
        env: { ...process.env, TOLLRAIL_API_URL: apiUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdoutBuf = '';
      const pending = new Map();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const { resolve, timer } = pending.get(msg.id);
              clearTimeout(timer);
              pending.delete(msg.id);
              resolve(msg);
            }
          } catch {
            // Checked in live 23
          }
        }
      });

      const sendRpc = (id, method, params = {}) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP live pay timeout for ${method}`));
        }, 45_000);
        pending.set(id, { resolve, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

      try {
        await sendRpc(1, 'initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'tollrail-test-pay', version: '1.0.0' },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        const call = await sendRpc(2, 'tools/call', {
          name: 'tollrail_pay_and_fetch',
          arguments: {
            url: `${apiUrl}/api/v1/network/fees`,
            protocol: 'x402',
            asset: 'EURC',
            maxSpend: '0.20',
            idempotencyKey: 'e2e-mcp-eurc-1',
          },
        });
        const payload = JSON.parse(call.result.content[0].text);
        assert.equal(payload.paid, true, `MCP live pay failed: ${JSON.stringify(payload)}`);
        assert.equal(payload.protocolUsed, 'x402-v2');
        assert.equal(payload.assetCode, 'EURC');
        assert.ok(/^[0-9a-f]{64}$/i.test(payload.txHash), `Expected 64-hex txHash, got ${payload.txHash}`);
        assert.equal(payload.data?.protocolVersion, 30);
        const v = await verifyTransactionOnChain(payload.txHash);
        assert.equal(v.confirmed, true);
        txs.mcp_eurc = { txHash: payload.txHash, ledger: v.ledger, feeStroops: v.feeChargedStroops };
      } finally {
        child.kill('SIGTERM');
      }
    });

    await test('live 25: Playground API supports dryRun, live Testnet settle & rejects SSRF/external URL (400)', async () => {
      const bad = await fetch(`${apiUrl}/api/playground/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: 'https://evil.example/api', protocol: 'x402', asset: 'EURC' }),
      });
      assert.equal(bad.status, 400);

      const badProto = await fetch(`${apiUrl}/api/playground/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: '//evil.example/api', protocol: 'x402', asset: 'EURC' }),
      });
      assert.equal(badProto.status, 400);

      const dry = await fetch(`${apiUrl}/api/playground/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: '/api/v1/network/fees', protocol: 'auto', asset: 'EURC', dryRun: true }),
      }).then((r) => r.json());
      assert.equal(dry.status, 402);
      assert.equal(dry.selectedProtocol, 'x402-v2');

      const live = await fetch(`${apiUrl}/api/playground/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: '/api/v1/network/fees', protocol: 'x402', asset: 'XLM', dryRun: false }),
      }).then((r) => r.json());
      assert.equal(live.paid, true);
      assert.equal(live.assetCode, 'XLM');
      assert.ok(/^[0-9a-f]{64}$/i.test(live.txHash));
      txs.playground_xlm = { txHash: live.txHash, ledger: live.ledger, feeStroops: live.feeStroops };
    });

    await test('live 26: Soroban getEvents SAC indexer reconciles live EURC + XLM settlements', async () => {
      const oc = await fetch(`${apiUrl}/api/index/onchain?lookback=1500&limit=100`).then((r) => r.json());
      assert.equal(oc.network, 'stellar:testnet');
      assert.ok(oc.onChainCount >= 2, `Expected >=2 on-chain events, got ${oc.onChainCount}`);
      assert.ok(oc.matchedTollrailCount >= 2, `Expected >=2 matched Tollrail events, got ${oc.matchedTollrailCount}`);
      assert.ok(oc.eurcTransfers >= 1, `Expected >=1 EURC transfer, got ${oc.eurcTransfers}`);
      assert.ok(oc.xlmTransfers >= 1, `Expected >=1 XLM transfer, got ${oc.xlmTransfers}`);
      liveEvidence.onChain = {
        onChainCount: oc.onChainCount,
        matchedTollrailCount: oc.matchedTollrailCount,
        eurcTransfers: oc.eurcTransfers,
        xlmTransfers: oc.xlmTransfers,
        rpcLedgerWindow: oc.rpcLedgerWindow,
      };
    });

    await test('live 27: /api/index/protocol-breakdown exposes protocol split, proxy & replay/idempotency stats', async () => {
      const bd = await fetch(`${apiUrl}/api/index/protocol-breakdown`).then((r) => r.json());
      assert.ok(bd.protocols['x402-v2'] >= 3);
      assert.ok(bd.protocols['mpp-pull'] >= 1);
      assert.ok(bd.protocols['mpp-push'] >= 1);
      assert.ok(bd.protocols.proxy >= 1);
      assert.ok(bd.idempotentReplays >= 1);
      assert.ok(bd.blockedReplays >= 1);
      liveEvidence.breakdown = {
        totalSettlements: bd.totalSettlements,
        protocols: bd.protocols,
        idempotentReplays: bd.idempotentReplays,
        blockedReplays: bd.blockedReplays,
      };
    });

    await test('live 28: Dashboard static assets serve HTTP 200 with zero stale Orbit402 branding', async () => {
      for (const path of ['/', '/styles.css', '/app.js']) {
        const res = await fetch(`${apiUrl}${path}`);
        assert.equal(res.status, 200, `Expected HTTP 200 for ${path}`);
        const text = await res.text();
        assert.equal(/orbit402/i.test(text), false, `Found stale Orbit402 string in ${path}`);
      }
      const html = await fetch(`${apiUrl}/`).then((r) => r.text());
      assert.ok(html.includes('Live Testnet payment playground'));
      assert.ok(html.includes('Live Soroban getEvents feed'));
    });

    await test('live 29: Symmetric MPP Pull in custom EURC SAC settles gaslessly on Testnet', async () => {
      const res = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
        protocol: 'mpp-pull',
        asset: 'EURC',
        maxSpend: '0.10',
        allowHosts: ['127.0.0.1'],
        idempotencyKey: 'e2e-mpp-pull-eurc-1',
        wallets,
        ledgerFile: spendLedgerFile,
      });
      assert.equal(res.paid, true);
      assert.equal(res.protocol, 'mpp-pull');
      assert.equal(res.assetCode, 'EURC');
      assert.ok(/^[0-9a-f]{64}$/i.test(res.txHash), `Expected 64-hex txHash, got ${res.txHash}`);
      const v = await verifyTransactionOnChain(res.txHash);
      assert.equal(v.confirmed, true);
      txs.mpp_pull_eurc = { txHash: res.txHash, ledger: v.ledger, feeStroops: v.feeChargedStroops };
    });

    await test('live 30: Unsupported MPP asset header returns crisp HTTP 400', async () => {
      const res = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { 'X-Tollrail-Mpp-Asset': 'DOGE' },
      });
      assert.equal(res.status, 400);
      const json = await res.json();
      assert.match(json.error, /Unsupported MPP asset/i);
      assert.ok(Array.isArray(json.supportedAssets));
      assert.ok(json.supportedAssets.includes('EURC'));
      assert.ok(json.supportedAssets.includes('XLM'));
    });

    await test('adv 31: Malformed PAYMENT-SIGNATURE header rejected cleanly without crash', async () => {
      const res = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { 'PAYMENT-SIGNATURE': 'NOT_BASE64_GARBAGE!!!' },
      });
      assert.ok(res.status === 400 || res.status === 402, `Expected 400/402, got ${res.status}`);
      const alive = await fetch(`${apiUrl}/health`);
      assert.equal(alive.status, 200);
    });

    await test('adv 32: Malformed Authorization: Payment header rejected cleanly without crash', async () => {
      const res = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { Authorization: 'Payment %%%NOT_VALID_JSON%%%' },
      });
      assert.ok(res.status === 400 || res.status === 402, `Expected 400/402, got ${res.status}`);
      const json = await res.json();
      assert.equal(json.charged, false);
      const alive = await fetch(`${apiUrl}/health`);
      assert.equal(alive.status, 200);
    });

    await test('adv 33: Idempotency-Key reused with different route returns 409 and increments keyConflicts', async () => {
      const conflict = await fetch(`${apiUrl}/api/v1/asset/${NATIVE_XLM_SAC}/inspect`, {
        headers: {
          'PAYMENT-SIGNATURE': 'SOME_OTHER_CREDENTIAL_XYZ',
          'Idempotency-Key': 'e2e-x402-eurc-1',
        },
      });
      assert.equal(conflict.status, 409);
      const json = await conflict.json();
      assert.equal(json.error, 'IDEMPOTENCY_KEY_CONFLICT');
      const bd = await fetch(`${apiUrl}/api/index/protocol-breakdown`).then((r) => r.json());
      assert.ok(bd.keyConflicts >= 1, `Expected keyConflicts >= 1, got ${bd.keyConflicts}`);
    });

    await test('adv 34: Facilitator rejects tampered/underpaid amount or wrong recipient', async () => {
      const badReq = await fetch(`${facUrl}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentPayload: { x402Version: 2, payload: { transaction: 'AAAA' } },
          paymentRequirements: {
            scheme: 'exact',
            network: 'stellar:testnet',
            asset: wallets.assets.EURC.contractId,
            amount: '1',
            payTo: wallets.accounts.buyer.publicKey,
          },
        }),
      }).then((r) => r.json());
      assert.equal(badReq.isValid, false);

      // Tampered x402 API call with wrong recipient/underpaid header is refused (402)
      const forged = Buffer.from(JSON.stringify({
        x402Version: 2,
        accepted: { scheme: 'exact', network: 'stellar:testnet', asset: wallets.assets.EURC.contractId, amount: '1', payTo: wallets.accounts.buyer.publicKey },
        payload: { transaction: 'AAAA' },
      })).toString('base64');
      const apiRes = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { 'PAYMENT-SIGNATURE': forged },
      });
      assert.ok(apiRes.status === 400 || apiRes.status === 402, `Expected 400/402, got ${apiRes.status}`);
    });

    await test('adv 35: Playground enforces 20 req/min rate limit (HTTP 429) and blocks URL injection', async () => {
      let saw429 = false;
      for (let i = 0; i < 24; i++) {
        const r = await fetch(`${apiUrl}/api/playground/pay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: '/api/v1/network/fees', dryRun: true }),
        });
        if (r.status === 429) {
          saw429 = true;
          break;
        }
      }
      assert.equal(saw429, true, 'Expected Playground rate limiter to trigger HTTP 429 within 24 requests');
    });

    await test('adv 36: MCP v2 rejects invalid Zod params & enforces maxSpend cap over stdio', async () => {
      const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin/tollrail-mcp.js')], {
        env: { ...process.env, TOLLRAIL_API_URL: apiUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdoutBuf = '';
      const pending = new Map();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const { resolve, timer } = pending.get(msg.id);
              clearTimeout(timer);
              pending.delete(msg.id);
              resolve(msg);
            }
          } catch {
            // Checked in live 23
          }
        }
      });

      const sendRpc = (id, method, params = {}) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP adv timeout for ${method}`));
        }, 20_000);
        pending.set(id, { resolve, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

      try {
        await sendRpc(1, 'initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'tollrail-adv', version: '1.0.0' },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        // Invalid URL rejected by Zod schema
        const badZod = await sendRpc(2, 'tools/call', {
          name: 'tollrail_inspect_402',
          arguments: { url: 'not-a-valid-url' },
        });
        assert.ok(badZod.error || badZod.result?.isError, 'Expected Zod rejection for invalid URL');

        // maxSpend below endpoint price rejected without spending
        const capErr = await sendRpc(3, 'tools/call', {
          name: 'tollrail_pay_and_fetch',
          arguments: {
            url: `${apiUrl}/api/v1/network/fees`,
            protocol: 'x402',
            asset: 'EURC',
            maxSpend: '0.001',
          },
        });
        assert.equal(capErr.result?.isError, true);
        assert.match(capErr.result?.content?.[0]?.text || '', /Spend cap blocked/i);
      } finally {
        child.kill('SIGTERM');
      }
    });

    await test('adv 37: Graceful SIGTERM shutdown closes Facilitator + API cleanly (exit 0)', async () => {
      const child = spawn(process.execPath, [join(PROJECT_ROOT, 'src/demo.js'), '--keep-alive', '--no-payments'], {
        env: { ...process.env, API_PORT: '4120', FACILITATOR_PORT: '4121' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => { out += d; });

        let ready = false;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 250));
          try {
            const r = await fetch('http://127.0.0.1:4120/health');
            if (r.ok) {
              ready = true;
              break;
            }
          } catch {
            // Wait until bound
          }
        }
        assert.equal(ready, true, `Demo --keep-alive failed to bind: ${out.slice(0, 200)}`);

        const exitCode = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('Process did not exit cleanly within 5s after SIGTERM'));
          }, 5000);
          child.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
          });
          child.kill('SIGTERM');
        });
        assert.equal(exitCode, 0, `Expected exit code 0 on SIGTERM, got ${exitCode}`);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }
    });

    await test('plugin 38: Stellar CLI plugin bin/stellar-pay.js --help and --dry-run work cleanly', async () => {
      const execNode = (args) => new Promise((resolve, reject) => {
        const c = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        c.stdout.on('data', (d) => { out += d; });
        c.stderr.on('data', (d) => { err += d; });
        c.once('error', reject);
        c.once('exit', (code) => resolve({ code, out, err }));
      });
      const help = await execNode([join(PROJECT_ROOT, 'bin/stellar-pay.js'), '--help']);
      assert.equal(help.code, 0);
      assert.match(help.out, /stellar pay <url>/i);
      assert.match(help.out, /tollrail-pay <url>/i);
      assert.match(help.out, /--allow-mainnet/i);

      const dry = await execNode([join(PROJECT_ROOT, 'bin/stellar-pay.js'), `${apiUrl}/api/v1/network/fees`, '--dry-run', '--json']);
      assert.equal(dry.code, 0, `stellar-pay dry-run failed: ${dry.err}`);
      const dryJson = JSON.parse(dry.out);
      assert.equal(dryJson.status, 402);
      assert.equal(dryJson.dryRun, true);
    });

    await test('rfc9457 39: Error responses return application/problem+json while preserving 402 dual headers', async () => {
      const r402 = await fetch(`${apiUrl}/api/v1/network/fees`);
      assert.equal(r402.status, 402);
      assert.match(r402.headers.get('content-type') || '', /application\/problem\+json/i);
      assert.ok(r402.headers.get('payment-required'));
      assert.ok(/^Payment\s+/i.test(r402.headers.get('www-authenticate') || ''));
      const b402 = await r402.json();
      assert.equal(b402.status, 402);
      assert.ok(b402.type && b402.title && b402.detail && b402.instance);

      const r400 = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { 'X-Tollrail-Mpp-Asset': 'INVALID' },
      });
      assert.equal(r400.status, 400);
      assert.match(r400.headers.get('content-type') || '', /application\/problem\+json/i);
      const b400 = await r400.json();
      assert.equal(b400.charged, false);
      assert.ok(b400.type && b400.title && b400.detail);
    });

    await test('conformance 40: Wallet safety conformance script exits 0 (12/12 vectors)', async () => {
      const out = await new Promise((resolve, reject) => {
        const c = spawn(process.execPath, [join(PROJECT_ROOT, 'scripts/conformance.mjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        c.stdout.on('data', (d) => { stdout += d; });
        c.stderr.on('data', (d) => { stderr += d; });
        c.once('error', reject);
        c.once('exit', (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(out.code, 0, `conformance failed: ${out.stderr || out.stdout}`);
      assert.match(out.stdout, /12 \/ 12 safety vectors passed/);
    });

    await test('live 41: @stellar/mpp/channel open -> 3 off-chain metered chunks -> close on-chain (zero Rust)', async () => {
      const ch = await deployPaymentChannel({
        buyerSecret: wallets.accounts.buyer.secretKey,
        merchantPublicKey: wallets.accounts.merchant.publicKey,
        tokenContractId: NATIVE_XLM_SAC,
        depositDecimal: '0.10',
        refundWaitingPeriod: 100,
      });
      assert.ok(ch.channelId.startsWith('C'));
      const streamUrl = `${apiUrl}/api/v1/stream/ledgers?channel=${ch.channelId}&chunkPrice=0.01`;

      // Minimal in-memory client cumulative store
      const mem = new Map();
      const cliStore = {
        async get(k) { return mem.has(k) ? mem.get(k) : null; },
        async put(k, v) { mem.set(k, v); },
        async delete(k) { mem.delete(k); },
        async update(k, fn) {
          const cur = mem.has(k) ? mem.get(k) : null;
          const next = await fn(cur);
          if (next?.op === 'set') {
            mem.set(k, next.value);
            return next.result;
          }
          if (next?.op === 'noop') return next.result;
          mem.set(k, next);
          return next;
        },
      };

      // 3 off-chain metered voucher chunks (cumulative: 0.01 -> 0.02 -> 0.03 XLM, zero on-chain tx per chunk!)
      for (let chunk = 1; chunk <= 3; chunk++) {
        const chalRes = await fetch(streamUrl);
        assert.equal(chalRes.status, 402, `Chunk ${chunk} challenge expected 402, got ${chalRes.status}: ${chalRes.status === 402 ? '' : await chalRes.clone().text()}`);
        const wwwAuth = chalRes.headers.get('www-authenticate');
        assert.ok(wwwAuth);
        const cum = decimalToStroops((0.01 * chunk).toFixed(2));
        const { authorization } = await createMppChannelCredential({
          wwwAuthenticate: wwwAuth,
          commitmentSecret: wallets.accounts.buyer.secretKey,
          action: 'voucher',
          cumulativeAmount: cum,
          allowedChannels: [ch.channelId],
          store: cliStore,
        });
        const okRes = await fetch(streamUrl, { headers: { Authorization: authorization } });
        assert.equal(okRes.status, 200, `Chunk ${chunk} failed: HTTP ${okRes.status}`);
        const okJson = await okRes.json();
        assert.equal(okJson.settlementMode, 'off_chain_voucher');
      }

      // Close on-chain with final cumulative voucher (0.04 XLM)
      const closeChalRes = await fetch(streamUrl);
      assert.equal(closeChalRes.status, 402, `Close challenge expected 402, got ${closeChalRes.status}: ${closeChalRes.status === 402 ? '' : await closeChalRes.clone().text()}`);
      const { authorization: closeAuth } = await createMppChannelCredential({
        wwwAuthenticate: closeChalRes.headers.get('www-authenticate'),
        commitmentSecret: wallets.accounts.buyer.secretKey,
        action: 'close',
        cumulativeAmount: decimalToStroops('0.04'),
        allowedChannels: [ch.channelId],
        store: cliStore,
      });
      const closeRes = await fetch(streamUrl, { headers: { Authorization: closeAuth } });
      assert.equal(closeRes.status, 200, `Channel close failed: HTTP ${closeRes.status}`);
      const closeJson = await closeRes.json();
      assert.equal(closeJson.settlementMode, 'on_chain_close');
      assert.ok(/^[0-9a-f]{64}$/i.test(closeJson.txHash), `Expected close txHash, got ${closeJson.txHash}`);
      const vc = await verifyTransactionOnChain(closeJson.txHash);
      assert.equal(vc.confirmed, true);
      liveEvidence.channel = {
        channelId: ch.channelId,
        wasmHash: ch.wasmHash,
        openTxHash: ch.deployTxHash,
        openLedger: ch.ledger,
        closeTxHash: closeJson.txHash,
        closeLedger: vc.ledger,
        closeFeeStroops: vc.feeChargedStroops,
      };
    });

    await test('sec 42: Idempotency-Key with NO credential returns 402 (never cached 200)', async () => {
      const noCred = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { 'Idempotency-Key': 'e2e-x402-eurc-1' },
      });
      assert.equal(noCred.status, 402, `Expected 402 without credential, got ${noCred.status}`);
      const json = await noCred.json();
      assert.equal(json.error, 'CREDENTIAL_REQUIRED');
      assert.equal(json.charged, false);

      const diffCred = await fetch(`${apiUrl}/api/v1/network/fees`, {
        headers: { 'Idempotency-Key': 'e2e-x402-eurc-1', 'PAYMENT-SIGNATURE': 'OTHER_CRED' },
      });
      assert.equal(diffCred.status, 409);
      const diffJson = await diffCred.json();
      assert.equal(diffJson.error, 'IDEMPOTENCY_KEY_CONFLICT');
    });

    await test('sec 43: HTTP in-flight Idempotency-Key lock returns 409 and releases on failed upstream (502)', async () => {
      // (a) Store unit lock semantics
      const store = createIdempotencyStore(join(tmpDir, 'idem-race.json'));
      assert.equal(store.reserve('race-key-1').ok, true);
      const r2 = store.reserve('race-key-1');
      assert.equal(r2.ok, false);
      assert.equal(r2.action, 'in_flight');
      store.release('race-key-1');
      assert.equal(store.reserve('race-key-1').ok, true);

      // (b) Parallel HTTP requests with same Idempotency-Key against slow MPP route (triggers lock during verify/fetch)
      const [pA, pB] = await Promise.all([
        fetch(`${apiUrl}/proxy/demo/slow`, {
          headers: { Authorization: 'Payment INVALID_A', 'Idempotency-Key': 'http-race-key-1' },
        }),
        new Promise((r) => setTimeout(r, 15)).then(() => fetch(`${apiUrl}/proxy/demo/slow`, {
          headers: { Authorization: 'Payment INVALID_B', 'Idempotency-Key': 'http-race-key-1' },
        })),
      ]);
      const statuses = [pA.status, pB.status].sort((a, b) => a - b);
      // Either fast malformed rejects (400) before holding lock OR parallel collision returns 409 IDEMPOTENCY_IN_FLIGHT.
      // Check genuine parallel lock with valid base64url JSON credential shape hitting /proxy/demo/slow (350ms):
      const validShapeCred = `Payment ${Buffer.from(JSON.stringify({ payload: { type: 'transaction', transaction: 'AAAA' } })).toString('base64url')}`;
      const [s1, s2] = await Promise.all([
        fetch(`${apiUrl}/proxy/demo/slow`, { headers: { Authorization: validShapeCred, 'Idempotency-Key': 'http-inflight-real-1' } }),
        new Promise((r) => setTimeout(r, 40)).then(() => fetch(`${apiUrl}/proxy/demo/slow`, {
          headers: { Authorization: validShapeCred, 'Idempotency-Key': 'http-inflight-real-1' },
        })),
      ]);
      assert.ok(s1.status === 409 || s2.status === 409, `Expected one concurrent request to get 409 IDEMPOTENCY_IN_FLIGHT, got ${s1.status}, ${s2.status} (shape=${statuses})`);
      const conflictResp = s1.status === 409 ? s1 : s2;
      const cJson = await conflictResp.json();
      assert.equal(cJson.error, 'IDEMPOTENCY_IN_FLIGHT');

      // (c) Failed upstream (502 on /proxy/demo/boom) releases the lock so subsequent retry is NOT stuck in 409
      const boom1 = await fetch(`${apiUrl}/proxy/demo/boom`, {
        headers: { Authorization: validShapeCred, 'Idempotency-Key': 'http-boom-release-1' },
      });
      assert.equal(boom1.status, 502);
      const boom2 = await fetch(`${apiUrl}/proxy/demo/boom`, {
        headers: { Authorization: validShapeCred, 'Idempotency-Key': 'http-boom-release-1' },
      });
      assert.equal(boom2.status, 502, `Expected lock released after 502 (not stuck in 409), got ${boom2.status}`);
    });

    await test('sec 44: Reverse proxy blocks 3xx redirect (redirect: manual SSRF lock)', async () => {
      let secretHit = false;
      const secretSrv = http.createServer((req, res) => { secretHit = true; res.writeHead(200); res.end('SECRET'); });
      await new Promise((r) => secretSrv.listen(0, '127.0.0.1', r));
      const secretPort = secretSrv.address().port;
      const redirSrv = http.createServer((req, res) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${secretPort}/secret` });
        res.end();
      });
      await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
      const redirPort = redirSrv.address().port;
      try {
        const { forwardToUpstream } = await import('../src/proxy.js');
        await assert.rejects(
          () => forwardToUpstream(
            { pathPrefix: '/proxy/r', upstreamUrl: `http://127.0.0.1:${redirPort}`, stripPrefix: true },
            new URL('http://127.0.0.1:4020/proxy/r/jump'),
            { allowedUpstreamHosts: ['127.0.0.1'] },
          ),
          /redirect blocked by SSRF guard/i,
        );
        assert.equal(secretHit, false, 'Redirect target must never be contacted');
      } finally {
        await new Promise((r) => redirSrv.close(r));
        await new Promise((r) => secretSrv.close(r));
      }
    });

    await test('sec 45: Junk payment headers trigger ZERO upstream proxy requests (Verify -> Fetch -> Settle)', async () => {
      const before = upstreamHits;
      const junkX402 = await fetch(`${apiUrl}/proxy/demo/should-not-hit`, {
        headers: { 'PAYMENT-SIGNATURE': 'NOT_VALID_BASE64!!!' },
      });
      assert.ok(junkX402.status === 400 || junkX402.status === 402);
      const junkMpp = await fetch(`${apiUrl}/proxy/demo/should-not-hit`, {
        headers: { Authorization: 'Payment %%%NOT_JSON%%%' },
      });
      assert.ok(junkMpp.status === 400 || junkMpp.status === 402);
      assert.equal(upstreamHits, before, `Upstream should NOT be hit on junk headers (hits jumped ${before} -> ${upstreamHits})`);
    });

    await test('sec 46: MCP v2 enforces server-side maxSpend ceiling & fails closed on whitespace TOLLRAIL_ALLOW_HOSTS', async () => {
      const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin/tollrail-mcp.js')], {
        env: { ...process.env, TOLLRAIL_API_URL: apiUrl, TOLLRAIL_ALLOW_HOSTS: ' ,  , ', TOLLRAIL_MCP_MAX_SPEND: '0.50' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdoutBuf = '';
      const pending = new Map();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const { resolve, timer } = pending.get(msg.id);
              clearTimeout(timer);
              pending.delete(msg.id);
              resolve(msg);
            }
          } catch {
            // Ignored
          }
        }
      });
      const sendRpc = (id, method, params = {}) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${method}`)); }, 15_000);
        pending.set(id, { resolve, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
      try {
        await sendRpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'sec46', version: '1.0' } });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        const overCap = await sendRpc(2, 'tools/call', {
          name: 'tollrail_pay_and_fetch',
          arguments: { url: `${apiUrl}/api/v1/network/fees`, maxSpend: '1.50' },
        });
        assert.equal(overCap.result?.isError, true);
        assert.match(overCap.result?.content?.[0]?.text || '', /exceeds server ceiling/i);

        const extHost = await sendRpc(3, 'tools/call', {
          name: 'tollrail_inspect_402',
          arguments: { url: 'https://external.example/api' },
        });
        assert.equal(extHost.result?.isError, true);
        assert.match(extHost.result?.content?.[0]?.text || '', /Host policy blocked/i);
      } finally {
        child.kill('SIGTERM');
      }
    });

    await test('sec 47: Stream route pins price/currency, ignores commitmentKey override & rejects wrong WASM/recipient (403)', async () => {
      // (a) Wrong-WASM contract (EURC SAC) -> 403 CHANNEL_VERIFICATION_FAILED
      const badWasm = await fetch(
        `${apiUrl}/api/v1/stream/ledgers?channel=${wallets.assets.EURC.contractId}&chunkPrice=0.0000001&currency=CBAD`,
      );
      assert.equal(badWasm.status, 403);
      const badWasmJson = await badWasm.json();
      assert.equal(badWasmJson.error, 'CHANNEL_VERIFICATION_FAILED');
      assert.equal(badWasmJson.charged, false);

      // (b) Correct-WASM + right-token channel with WRONG recipient (facilitator instead of merchant) -> 403
      const wrongRecipCh = await deployPaymentChannel({
        buyerSecret: wallets.accounts.buyer.secretKey,
        merchantPublicKey: wallets.accounts.facilitator.publicKey,
        tokenContractId: NATIVE_XLM_SAC,
        depositDecimal: '0.05',
        refundWaitingPeriod: 100,
      });
      const badRecipRes = await fetch(`${apiUrl}/api/v1/stream/ledgers?channel=${wrongRecipCh.channelId}`);
      assert.equal(badRecipRes.status, 403);
      const badRecipJson = await badRecipRes.json();
      assert.equal(badRecipJson.error, 'CHANNEL_VERIFICATION_FAILED');
      assert.match(badRecipJson.detail || '', /recipient mismatch/i);

      // (c) Fresh OPEN valid channel: pins chunkPrice=0.01 & XLM even if client tries query overrides,
      // AND (d) supplied ?commitmentKey=<attacker> override MUST be ignored so attacker-signed voucher
      // fails signature check against server-pinned buyer key (NOT "channel closed").
      const openCh = await deployPaymentChannel({
        buyerSecret: wallets.accounts.buyer.secretKey,
        merchantPublicKey: wallets.accounts.merchant.publicKey,
        tokenContractId: NATIVE_XLM_SAC,
        depositDecimal: '0.05',
        refundWaitingPeriod: 100,
      });
      const pinned = await fetch(
        `${apiUrl}/api/v1/stream/ledgers?channel=${openCh.channelId}&chunkPrice=0.0000001&currency=CBAD`,
      );
      assert.equal(pinned.status, 402);
      const pinnedJson = await pinned.json();
      assert.equal(pinnedJson.chunkPrice, '0.01');
      assert.equal(pinnedJson.assetCode, 'XLM');

      const { Keypair } = await import('@stellar/stellar-sdk');
      const attackerKP = Keypair.random();
      const spoofUrl = `${apiUrl}/api/v1/stream/ledgers?channel=${openCh.channelId}&commitmentKey=${attackerKP.publicKey()}`;
      const spoofChal = await fetch(spoofUrl);
      assert.equal(spoofChal.status, 402);
      const { authorization: forgedAuth } = await createMppChannelCredential({
        wwwAuthenticate: spoofChal.headers.get('www-authenticate'),
        commitmentSecret: attackerKP.secret(),
        action: 'voucher',
        cumulativeAmount: decimalToStroops('0.01'),
        allowedChannels: [openCh.channelId],
      });
      const spoofAttempt = await fetch(spoofUrl, { headers: { Authorization: forgedAuth } });
      assert.equal(spoofAttempt.status, 402, `Expected 402 rejecting attacker commitmentKey override, got ${spoofAttempt.status}`);
      const spoofBody = await spoofAttempt.text();
      assert.doesNotMatch(spoofBody, /already closed|has been closed/i);
      assert.match(spoofBody, /signature|verification failed/i, `Expected signature verification failure, got: ${spoofBody.slice(0, 200)}`);

      // (e) Correct-WASM + right-recipient + WRONG-TOKEN (EURC SAC instead of XLM SAC) -> 403 token mismatch
      const wrongTokCh = await deployPaymentChannel({
        buyerSecret: wallets.accounts.buyer.secretKey,
        merchantPublicKey: wallets.accounts.merchant.publicKey,
        tokenContractId: wallets.assets.EURC.contractId,
        depositDecimal: '0.05',
        refundWaitingPeriod: 100,
      });
      const badTokRes = await fetch(`${apiUrl}/api/v1/stream/ledgers?channel=${wrongTokCh.channelId}`);
      assert.equal(badTokRes.status, 403);
      const badTokJson = await badTokRes.json();
      assert.equal(badTokJson.error, 'CHANNEL_VERIFICATION_FAILED');
      assert.match(badTokJson.detail || '', /token mismatch/i);

      // (f) Third-party buyer commitment keypair (NOT demo buyer!) reads CommitmentKey on-chain & streams cleanly
      const thirdPartyKP = Keypair.random();
      const tpCh = await deployPaymentChannel({
        buyerSecret: wallets.accounts.buyer.secretKey,
        commitmentPublicKey: thirdPartyKP.publicKey(),
        merchantPublicKey: wallets.accounts.merchant.publicKey,
        tokenContractId: NATIVE_XLM_SAC,
        depositDecimal: '0.05',
        refundWaitingPeriod: 100,
      });
      const tpUrl = `${apiUrl}/api/v1/stream/ledgers?channel=${tpCh.channelId}`;
      const tpChal = await fetch(tpUrl);
      assert.equal(tpChal.status, 402);
      const { authorization: tpAuth } = await createMppChannelCredential({
        wwwAuthenticate: tpChal.headers.get('www-authenticate'),
        commitmentSecret: thirdPartyKP.secret(),
        action: 'voucher',
        cumulativeAmount: decimalToStroops('0.01'),
        allowedChannels: [tpCh.channelId],
      });
      const tpOk = await fetch(tpUrl, { headers: { Authorization: tpAuth } });
      assert.equal(tpOk.status, 200, `Expected third-party CommitmentKey channel to stream 200, got ${tpOk.status}`);
      const tpJson = await tpOk.json();
      assert.equal(tpJson.settlementMode, 'off_chain_voucher');

      // (g) Channel with low refundWaitingPeriod (5 < min 60) -> 403 CHANNEL_VERIFICATION_FAILED
      const shortWaitCh = await deployPaymentChannel({
        buyerSecret: wallets.accounts.buyer.secretKey,
        merchantPublicKey: wallets.accounts.merchant.publicKey,
        tokenContractId: NATIVE_XLM_SAC,
        depositDecimal: '0.05',
        refundWaitingPeriod: 5,
      });
      const shortWaitRes = await fetch(`${apiUrl}/api/v1/stream/ledgers?channel=${shortWaitCh.channelId}`);
      assert.equal(shortWaitRes.status, 403);
      const shortWaitJson = await shortWaitRes.json();
      assert.equal(shortWaitJson.error, 'CHANNEL_VERIFICATION_FAILED');
      assert.match(shortWaitJson.detail || '', /waiting period/i);

      // (h) Closed channel from live 41 -> 403 CHANNEL_VERIFICATION_FAILED (CloseEffectiveAtLedger set on-chain)
      const closedRes = await fetch(`${apiUrl}/api/v1/stream/ledgers?channel=${liveEvidence.channel.channelId}`);
      assert.equal(closedRes.status, 403);
      const closedJson = await closedRes.json();
      assert.equal(closedJson.error, 'CHANNEL_VERIFICATION_FAILED');
      assert.match(closedJson.detail || '', /closing or closed|CloseEffectiveAtLedger/i);
    });

    await test('sec 48: payEndpoint retries paid Idempotency-Key safely (spend caps, dropped-send recordSpend & 409 fail-closed)', async () => {
      const idemCache = join(tmpDir, 'idem-client-cache.json');
      const localSpend = join(tmpDir, 'sec48-spend.json');
      const key = 'payendpoint-idem-retry-48';
      const first = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
        protocol: 'x402',
        asset: 'EURC',
        maxSpend: '0.20',
        allowHosts: ['127.0.0.1'],
        idempotencyKey: key,
        idempotencyCacheFile: idemCache,
        wallets,
        ledgerFile: localSpend,
      });
      assert.equal(first.paid, true);
      assert.equal(first.idempotentReplay, false);

      // Direct no-credential HTTP call still fails closed with 402 CREDENTIAL_REQUIRED
      const rawNoCred = await fetch(`${apiUrl}/api/v1/network/fees`, { headers: { 'Idempotency-Key': key } });
      assert.equal(rawNoCred.status, 402);

      // Retry through payEndpoint resends cached credential -> recovers 200 with idempotentReplay=true & same txHash
      const retry = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
        protocol: 'x402',
        asset: 'EURC',
        maxSpend: '0.20',
        allowHosts: ['127.0.0.1'],
        idempotencyKey: key,
        idempotencyCacheFile: idemCache,
        wallets,
        ledgerFile: localSpend,
      });
      assert.equal(retry.paid, true);
      assert.equal(retry.idempotentReplay, true);
      assert.equal(retry.txHash, first.txHash);

      // Stricter maxSpend cap blocks cached retry BEFORE resending
      await assert.rejects(
        () => payEndpoint(`${apiUrl}/api/v1/network/fees`, {
          protocol: 'x402',
          asset: 'EURC',
          maxSpend: '0.001',
          allowHosts: ['127.0.0.1'],
          idempotencyKey: key,
          idempotencyCacheFile: idemCache,
          wallets,
          ledgerFile: localSpend,
        }),
        /Spend cap blocked/i,
      );

      // (a) Simulate a dropped first send (credential never reaches server), then retry via payEndpoint:
      // retry settles (!idempotentReplay) and MUST record spend in localSpend!
      const dropKey = 'payendpoint-drop-48';
      const dropSpend = join(tmpDir, 'sec48-drop-spend.json');
      const droppingFetch = async (u, init) => {
        if (init?.headers?.['PAYMENT-SIGNATURE']) throw new Error('simulated dropped connection');
        return fetch(u, init);
      };
      await assert.rejects(
        () => payEndpoint(`${apiUrl}/api/v1/network/fees`, {
          protocol: 'x402',
          asset: 'EURC',
          maxSpend: '0.20',
          allowHosts: ['127.0.0.1'],
          idempotencyKey: dropKey,
          idempotencyCacheFile: idemCache,
          wallets,
          ledgerFile: dropSpend,
          fetchImpl: droppingFetch,
        }),
        /simulated dropped connection/,
      );
      const recovered = await payEndpoint(`${apiUrl}/api/v1/network/fees`, {
        protocol: 'x402',
        asset: 'EURC',
        maxSpend: '0.20',
        allowHosts: ['127.0.0.1'],
        idempotencyKey: dropKey,
        idempotencyCacheFile: idemCache,
        wallets,
        ledgerFile: dropSpend,
      });
      assert.equal(recovered.paid, true);
      assert.equal(recovered.idempotentReplay, false);
      const { readSpendLedger } = await import('../src/cli.js');
      const dayKey = new Date().toISOString().slice(0, 10);
      assert.equal(readSpendLedger(dropSpend)?.[dayKey]?.EURC, '100000', 'Dropped-first-send retry must recordSpend!');

      // (b) 409 response on cached replay fails closed without signing a second payment
      let calls = 0;
      const conflictFetch = async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: 'IDEMPOTENCY_IN_FLIGHT' }), {
          status: 409,
          headers: { 'Content-Type': 'application/problem+json' },
        });
      };
      await assert.rejects(
        () => payEndpoint(`${apiUrl}/api/v1/network/fees`, {
          protocol: 'x402',
          asset: 'EURC',
          maxSpend: '0.20',
          allowHosts: ['127.0.0.1'],
          idempotencyKey: key,
          idempotencyCacheFile: idemCache,
          wallets,
          ledgerFile: localSpend,
          fetchImpl: conflictFetch,
        }),
        /HTTP 409.*refusing to sign a second payment/i,
      );
      assert.equal(calls, 1, 'Must stop immediately on 409 without fetching 402 or signing again');
    });
  } finally {
    await closeServer(apiApp.server);
    await closeServer(facApp.server);
    await closeServer(upstreamServer);
  }
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

const peakRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log('\n=== SUMMARY ===');
console.log(JSON.stringify({ passed, failed, total: results.length, peakRssMb }, null, 2));
if (liveEvidence) console.log('LIVE EVIDENCE:', JSON.stringify(liveEvidence, null, 2));
if (failed > 0) process.exitCode = 1;
