// Idempotent Stellar Testnet bootstrap for Tollrail ($0 upfront via Friendbot).
// Generates fresh ephemeral Issuer, Facilitator, Merchant, and Buyer wallets,
// creates a real Testnet EURC classic asset, opens trustlines, mints 500 EURC to Buyer,
// and deploys its real Stellar Asset Contract (SAC) on Soroban Testnet.
// Never prints secret keys.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc as SorobanRpc,
} from '@stellar/stellar-sdk';
import {
  DEFAULT_FRIENDBOT_URL,
  DEFAULT_HORIZON_URL,
  DEFAULT_RPC_URL,
  LOCAL_DIR,
  NATIVE_XLM_SAC,
  TOKEN_DECIMALS,
  USDC_TESTNET_SAC,
  WALLETS_FILE,
} from './config.js';

async function fundWithFriendbot(publicKey) {
  const res = await fetch(`${DEFAULT_FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`, {
    signal: AbortSignal.timeout(25_000),
  });
  if (res.status === 400) {
    const text = await res.text();
    if (/createAccountAlreadyExist/i.test(text)) return { alreadyFunded: true, hash: null };
    throw new Error(`Friendbot HTTP 400 for ${publicKey}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(`Friendbot HTTP ${res.status} for ${publicKey}`);
  const j = await res.json().catch(() => ({}));
  return { alreadyFunded: false, hash: j.hash || null };
}

async function waitForAccount(horizon, publicKey, attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await horizon.loadAccount(publicKey);
    } catch {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  throw new Error(`Account ${publicKey} did not appear on Horizon in time`);
}

async function deploySacIfNeeded(rpcServer, deployerKeypair, eurcAsset) {
  const contractId = eurcAsset.contractId(Networks.TESTNET);

  try {
    const { Address, xdr } = await import('@stellar/stellar-sdk');
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const existing = await rpcServer.getLedgerEntries(key);
    if (existing?.entries?.length > 0) {
      return { contractId, txHash: null, alreadyDeployed: true };
    }
  } catch {
    // Proceed to deploy
  }

  const acct = await rpcServer.getAccount(deployerKeypair.publicKey());
  const built = new TransactionBuilder(acct, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.createStellarAssetContract({ asset: eurcAsset }))
    .setTimeout(60)
    .build();

  const prepared = await rpcServer.prepareTransaction(built);
  prepared.sign(deployerKeypair);
  const sendRes = await rpcServer.sendTransaction(prepared);

  if (sendRes.status === 'ERROR') {
    throw new Error(`SAC deploy sendTransaction ERROR: ${JSON.stringify(sendRes.errorResult ?? sendRes)}`);
  }

  for (let i = 0; i < 20; i++) {
    const tx = await rpcServer.getTransaction(sendRes.hash);
    if (tx.status === 'SUCCESS') return { contractId, txHash: sendRes.hash, alreadyDeployed: false };
    if (tx.status === 'FAILED') throw new Error(`SAC deploy transaction FAILED: ${sendRes.hash}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`SAC deploy timed out waiting for confirmation: ${sendRes.hash}`);
}

export async function runBootstrap({ force = false, logger = console.log } = {}) {
  if (!existsSync(LOCAL_DIR)) mkdirSync(LOCAL_DIR, { recursive: true, mode: 0o700 });

  let existing = null;
  if (!force && existsSync(WALLETS_FILE)) {
    try {
      existing = JSON.parse(readFileSync(WALLETS_FILE, 'utf8'));
    } catch {
      existing = null;
    }
  }

  if (existing?.assets?.EURC?.contractId && existing?.accounts?.buyer?.secretKey && !force) {
    const hz = new Horizon.Server(DEFAULT_HORIZON_URL);
    try {
      await hz.loadAccount(existing.accounts.buyer.publicKey);
      logger(`Bootstrap already complete (EURC SAC: ${existing.assets.EURC.contractId}).`);
      return existing;
    } catch {
      logger('Testnet reset detected — re-funding existing ephemeral wallets...');
    }
  }

  const mkOrReuse = (role) => {
    const prev = existing?.accounts?.[role];
    if (prev?.secretKey) {
      const kp = Keypair.fromSecret(prev.secretKey);
      return { publicKey: kp.publicKey(), secretKey: kp.secret(), kp };
    }
    const kp = Keypair.random();
    return { publicKey: kp.publicKey(), secretKey: kp.secret(), kp };
  };

  const issuer = mkOrReuse('issuer');
  const facilitator = mkOrReuse('facilitator');
  const merchant = mkOrReuse('merchant');
  const buyer = mkOrReuse('buyer');

  const setupTxs = { ...(existing?.setupTxs || {}) };
  logger('Funding 4 fresh ephemeral Testnet accounts via Friendbot...');
  for (const [role, acct] of [
    ['issuer', issuer],
    ['facilitator', facilitator],
    ['merchant', merchant],
    ['buyer', buyer],
  ]) {
    const fb = await fundWithFriendbot(acct.publicKey);
    if (fb.hash) setupTxs[`friendbot_${role}`] = fb.hash;
    logger(`  ${role.padEnd(11)} ${acct.publicKey} ${fb.alreadyFunded ? '(already funded)' : '(funded 10,000 XLM)'}`);
  }

  const horizon = new Horizon.Server(DEFAULT_HORIZON_URL);
  const rpcServer = new SorobanRpc.Server(DEFAULT_RPC_URL);
  const eurcAsset = new Asset('EURC', issuer.publicKey);

  for (const [role, acct] of [
    ['buyer', buyer],
    ['merchant', merchant],
  ]) {
    const loaded = await waitForAccount(horizon, acct.publicKey);
    const hasTrust = (loaded.balances || []).some(
      (b) => b.asset_code === 'EURC' && b.asset_issuer === issuer.publicKey,
    );
    if (!hasTrust) {
      const tx = new TransactionBuilder(loaded, {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(Operation.changeTrust({ asset: eurcAsset }))
        .setTimeout(60)
        .build();
      tx.sign(acct.kp);
      const res = await horizon.submitTransaction(tx);
      setupTxs[`trustline_${role}_eurc`] = res.hash;
      logger(`  trustline   ${role} -> EURC (${res.hash})`);
    }
  }

  const buyerLoaded = await waitForAccount(horizon, buyer.publicKey);
  const eurcBal = Number(
    (buyerLoaded.balances || []).find((b) => b.asset_code === 'EURC' && b.asset_issuer === issuer.publicKey)?.balance ||
      0,
  );
  if (eurcBal < 100) {
    const issuerLoaded = await waitForAccount(horizon, issuer.publicKey);
    const mintTx = new TransactionBuilder(issuerLoaded, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: buyer.publicKey,
          asset: eurcAsset,
          amount: '500.0000000',
        }),
      )
      .setTimeout(60)
      .build();
    mintTx.sign(issuer.kp);
    const mintRes = await horizon.submitTransaction(mintTx);
    setupTxs.mint_buyer_500_eurc = mintRes.hash;
    logger(`  minted      500 EURC -> buyer (${mintRes.hash})`);
  }

  logger('Deploying Testnet EURC Stellar Asset Contract (SAC)...');
  const sacRes = await deploySacIfNeeded(rpcServer, issuer.kp, eurcAsset);
  if (sacRes.txHash) setupTxs.deploy_eurc_sac = sacRes.txHash;
  logger(`  EURC SAC    ${sacRes.contractId} ${sacRes.alreadyDeployed ? '(already deployed)' : `(${sacRes.txHash})`}`);

  const walletBundle = {
    network: 'stellar:testnet',
    passphrase: Networks.TESTNET,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    accounts: {
      issuer: { publicKey: issuer.publicKey, secretKey: issuer.secretKey },
      facilitator: { publicKey: facilitator.publicKey, secretKey: facilitator.secretKey },
      merchant: { publicKey: merchant.publicKey, secretKey: merchant.secretKey },
      buyer: { publicKey: buyer.publicKey, secretKey: buyer.secretKey },
    },
    assets: {
      EURC: {
        code: 'EURC',
        issuer: issuer.publicKey,
        contractId: sacRes.contractId,
        decimals: TOKEN_DECIMALS,
      },
      XLM: {
        code: 'XLM',
        issuer: null,
        contractId: NATIVE_XLM_SAC,
        decimals: TOKEN_DECIMALS,
      },
      USDC: {
        code: 'USDC',
        issuer: null,
        contractId: USDC_TESTNET_SAC,
        decimals: TOKEN_DECIMALS,
      },
    },
    setupTxs,
  };

  writeFileSync(WALLETS_FILE, JSON.stringify(walletBundle, null, 2), { encoding: 'utf8', mode: 0o600 });
  chmodSync(WALLETS_FILE, 0o600);
  logger(`Saved ephemeral wallets to ${WALLETS_FILE} (chmod 600, gitignored).`);
  return walletBundle;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBootstrap({ force: process.argv.includes('--force') }).catch((err) => {
    console.error('Bootstrap failed:', err.message);
    process.exitCode = 1;
  });
}
