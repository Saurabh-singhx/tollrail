// Independent zero-trust on-chain proof verifier for Tollrail.
// Reads TESTNET_PROOFS.json and verifies every archived contract and transaction hash
// directly against public Stellar Testnet Horizon and Soroban RPC with ZERO local secrets.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Address, Contract, xdr } from '@stellar/stellar-sdk';
import { DEFAULT_HORIZON_URL, DEFAULT_RPC_URL, PROJECT_ROOT } from '../src/config.js';

const args = process.argv.slice(2);
const syncDocs = args.includes('--sync-docs');
const PROOFS_PATH = args.find((a) => !a.startsWith('-')) || join(PROJECT_ROOT, 'TESTNET_PROOFS.json');

async function verifyContractExists(contractId, rpcUrl) {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(contractId).address().toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getLedgerEntries',
      params: { keys: [key.toXDR('base64')] },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Soroban RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`Soroban RPC error: ${data.error.message || JSON.stringify(data.error)}`);
  const entry = data.result?.entries?.[0];
  if (!entry) return { ok: false, reason: 'Ledger entry not found' };
  // Validate contractId format via Address helper
  Address.fromString(contractId);
  return { ok: true, lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq };
}

async function verifyTransaction(txHash, horizonUrl) {
  const res = await fetch(`${horizonUrl.replace(/\/+$/, '')}/transactions/${txHash}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return { ok: false, reason: `Horizon HTTP ${res.status}` };
  const tx = await res.json();
  return {
    ok: Boolean(tx.successful),
    ledger: tx.ledger,
    feeCharged: tx.fee_charged,
    createdAt: tx.created_at,
  };
}

async function main() {
  const proofs = JSON.parse(readFileSync(PROOFS_PATH, 'utf8'));
  const horizonUrl = proofs.horizonUrl || DEFAULT_HORIZON_URL;
  const rpcUrl = proofs.rpcUrl || DEFAULT_RPC_URL;

  console.log(`=== Tollrail Zero-Trust On-Chain Proof Verifier (${proofs.network}, Protocol ${proofs.protocolVersion}) ===`);
  let total = 0;
  let passed = 0;

  for (const [key, info] of Object.entries(proofs.contracts || {})) {
    total += 1;
    try {
      const check = await verifyContractExists(info.contractId, rpcUrl);
      if (check.ok) {
        passed += 1;
        console.log(`PASS [CONTRACT] ${key}: ${info.contractId} (lastModifiedLedger=${check.lastModifiedLedgerSeq})`);
      } else {
        console.error(`FAIL [CONTRACT] ${key}: ${info.contractId} — ${check.reason}`);
      }
      if (info.deployTxHash) {
        total += 1;
        const dtx = await verifyTransaction(info.deployTxHash, horizonUrl);
        if (dtx.ok) {
          passed += 1;
          console.log(`PASS [DEPLOY_TX] ${key}: ${info.deployTxHash} (ledger=${dtx.ledger}, fee=${dtx.feeCharged} str)`);
        } else {
          console.error(`FAIL [DEPLOY_TX] ${key}: ${info.deployTxHash} — ${dtx.reason}`);
        }
      }
    } catch (err) {
      console.error(`FAIL [CONTRACT] ${key}: ${err.message}`);
    }
  }

  for (const [flow, tx] of Object.entries(proofs.transactions || {})) {
    total += 1;
    try {
      const check = await verifyTransaction(tx.txHash, horizonUrl);
      if (check.ok) {
        passed += 1;
        console.log(`PASS [TX] ${flow} (${tx.asset} ${tx.amount}): ${tx.txHash} (ledger=${check.ledger}, fee=${check.feeCharged} str)`);
      } else {
        console.error(`FAIL [TX] ${flow}: ${tx.txHash} — ${check.reason}`);
      }
    } catch (err) {
      console.error(`FAIL [TX] ${flow}: ${err.message}`);
    }
  }

  for (const [flow, ch] of Object.entries(proofs.channels || {})) {
    total += 1;
    try {
      const check = await verifyContractExists(ch.channelId, rpcUrl);
      if (check.ok) {
        passed += 1;
        console.log(`PASS [CHANNEL] ${flow}: ${ch.channelId} (lastModifiedLedger=${check.lastModifiedLedgerSeq})`);
      } else {
        console.error(`FAIL [CHANNEL] ${flow}: ${ch.channelId} — ${check.reason}`);
      }
      for (const txKey of ['openTxHash', 'closeTxHash']) {
        if (!ch[txKey]) continue;
        total += 1;
        const txCheck = await verifyTransaction(ch[txKey], horizonUrl);
        if (txCheck.ok) {
          passed += 1;
          console.log(`PASS [CHANNEL_${txKey.toUpperCase()}] ${flow}: ${ch[txKey]} (ledger=${txCheck.ledger}, fee=${txCheck.feeCharged} str)`);
        } else {
          console.error(`FAIL [CHANNEL_${txKey.toUpperCase()}] ${flow}: ${ch[txKey]} — ${txCheck.reason}`);
        }
      }
    } catch (err) {
      console.error(`FAIL [CHANNEL] ${flow}: ${err.message}`);
    }
  }

  console.log(`\nSUMMARY: ${passed} / ${total} on-chain proofs verified.`);
  if (syncDocs && passed === total) {
    const dest = join(PROJECT_ROOT, 'docs', 'proofs.json');
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(PROOFS_PATH, dest);
    console.log(`Synced verified proofs -> ${dest}`);
  }
  if (passed !== total) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Proof verifier failed:', err.message);
  process.exitCode = 1;
});
