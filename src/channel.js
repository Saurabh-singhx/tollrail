// Zero-Rust Stellar Testnet One-Way Payment Channel deployer & streaming helper
// for `@stellar/mpp/channel`. Uses the live Testnet one-way channel WASM directly
// via `Operation.createCustomContract` — no Rust/Cargo/Soroban CLI required.

import { randomBytes } from 'node:crypto';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  DEFAULT_RPC_URL,
  NATIVE_XLM_SAC,
  STELLAR_TESTNET_CAIP2,
  STELLAR_TESTNET_PASSPHRASE,
  TOKEN_DECIMALS,
  decimalToStroops,
} from './config.js';
import { assertSafeChallenge } from './wallet_guard.js';

// Verified live on Stellar Testnet (liveUntilLedger >= 6,917,673; 11,881 bytes).
export const CHANNEL_WASM_HASH = 'f9b7fdf860ce427097226f45f72b336763ca55d46c967076a94eb9682d8c484b';

export async function verifyChannelContractOnChain(
  channelId,
  {
    expectedWasmHash = CHANNEL_WASM_HASH,
    expectedRecipient = null,
    expectedToken = null,
    minRefundWaitingPeriod = 60,
    rpcUrl = DEFAULT_RPC_URL,
    networkPassphrase = STELLAR_TESTNET_PASSPHRASE,
  } = {},
) {
  if (!/^C[A-Z2-7]{55}$/.test(String(channelId || ''))) {
    throw new Error(`Invalid channel contract ID: "${channelId}"`);
  }
  const server = new rpc.Server(rpcUrl);

  // 1. Verify contract instance WASM hash matches official channel WASM
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(channelId).address().toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const entryRes = await server.getLedgerEntries(key);
  const entry = entryRes?.entries?.[0];
  if (!entry) throw new Error(`Channel contract ${channelId} not found on chain`);

  const parsed = entry.val;
  const exec = parsed?.contractData?.val?.value?.executable;
  const wasmHashBuf = exec?.type === 'contractExecutableWasm'
    ? (exec.wasmHash?.value ?? exec.wasmHash ?? exec.value)
    : null;
  if (!wasmHashBuf) {
    throw new Error(`Channel contract ${channelId} is not a WASM contract`);
  }
  const actualWasmHash = Buffer.from(wasmHashBuf).toString('hex');
  if (expectedWasmHash && actualWasmHash.toLowerCase() !== String(expectedWasmHash).toLowerCase()) {
    throw new Error(`Channel WASM hash mismatch: expected ${expectedWasmHash}, got ${actualWasmHash}`);
  }

  // 2. Read To, Token, CommitmentKey, RefundWaitingPeriod & CloseEffectiveAtLedger directly from instance storage (single RPC call!)
  const storage = parsed?.contractData?.val?.value?.storage || [];
  let actualRecipient = null;
  let actualToken = null;
  let commitmentKey = null;
  let refundWaitingPeriod = null;
  let closeEffectiveAtLedger = null;
  for (const kv of storage) {
    let kName = null;
    try {
      const kNative = scValToNative(kv?.key);
      kName = Array.isArray(kNative) ? String(kNative[0]) : String(kNative);
    } catch {
      continue;
    }
    if (kName === 'To') {
      actualRecipient = String(scValToNative(kv.val));
    } else if (kName === 'Token') {
      actualToken = String(scValToNative(kv.val));
    } else if (kName === 'CommitmentKey') {
      const rawBytes = kv.val?.bytes?.value ?? scValToNative(kv.val);
      if (rawBytes && rawBytes.length === 32) {
        commitmentKey = StrKey.encodeEd25519PublicKey(Buffer.from(rawBytes));
      }
    } else if (kName === 'RefundWaitingPeriod') {
      const raw = scValToNative(kv.val);
      refundWaitingPeriod = raw === null || raw === undefined ? null : Number(raw);
    } else if (kName === 'CloseEffectiveAtLedger') {
      const raw = scValToNative(kv.val);
      closeEffectiveAtLedger = raw === null || raw === undefined ? null : Number(raw);
    }
  }

  // Fallback simulation only if instance storage layout differs
  if (!actualRecipient || !actualToken) {
    const contract = new Contract(channelId);
    const dummy = new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
    const simAddr = async (fnName) => {
      const tx = new TransactionBuilder(dummy, { fee: '100', networkPassphrase })
        .addOperation(contract.call(fnName))
        .setTimeout(30)
        .build();
      const sim = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
        throw new Error(`Failed to simulate ${fnName}() on channel ${channelId}`);
      }
      return String(scValToNative(sim.result.retval));
    };
    const [r, t] = await Promise.all([simAddr('to'), simAddr('token')]);
    actualRecipient = actualRecipient || r;
    actualToken = actualToken || t;
  }

  if (expectedRecipient && actualRecipient !== expectedRecipient) {
    throw new Error(`Channel recipient mismatch: expected ${expectedRecipient}, got ${actualRecipient}`);
  }
  if (expectedToken && actualToken !== expectedToken) {
    throw new Error(`Channel token mismatch: expected ${expectedToken}, got ${actualToken}`);
  }
  if (!commitmentKey) {
    throw new Error(`Channel contract ${channelId} missing readable on-chain CommitmentKey`);
  }
  if (minRefundWaitingPeriod > 0 && (refundWaitingPeriod === null || !Number.isFinite(refundWaitingPeriod) || refundWaitingPeriod < minRefundWaitingPeriod)) {
    throw new Error(
      `Channel refund waiting period (${refundWaitingPeriod ?? 'missing'} ledgers) is below server minimum (${minRefundWaitingPeriod} ledgers)`,
    );
  }
  if (closeEffectiveAtLedger !== null && Number.isFinite(closeEffectiveAtLedger)) {
    throw new Error(
      `Channel is already closing or closed (CloseEffectiveAtLedger=${closeEffectiveAtLedger})`,
    );
  }

  return {
    ok: true,
    channelId,
    wasmHash: actualWasmHash,
    recipient: actualRecipient,
    token: actualToken,
    commitmentKey,
    refundWaitingPeriod,
    closeEffectiveAtLedger,
  };
}

export async function deployPaymentChannel({
  buyerSecret,
  commitmentPublicKey = null,
  merchantPublicKey,
  tokenContractId = NATIVE_XLM_SAC,
  depositDecimal = '0.20',
  refundWaitingPeriod = 100,
  rpcUrl = DEFAULT_RPC_URL,
  network = STELLAR_TESTNET_CAIP2,
  networkPassphrase = STELLAR_TESTNET_PASSPHRASE,
  maxDepositDecimal = '1.00',
  allowMainnet = false,
} = {}) {
  const depositAtomic = BigInt(decimalToStroops(String(depositDecimal), TOKEN_DECIMALS));
  assertSafeChallenge({
    network,
    assetContract: tokenContractId,
    payTo: merchantPublicKey,
    amountAtomic: depositAtomic.toString(),
    maxSpendDecimal: maxDepositDecimal,
    allowMainnet,
  });

  const buyerKP = Keypair.fromSecret(buyerSecret);
  const commitmentRawPub = commitmentPublicKey
    ? Keypair.fromPublicKey(commitmentPublicKey).rawPublicKey()
    : buyerKP.rawPublicKey();
  const server = new rpc.Server(rpcUrl);
  const salt = randomBytes(32);

  const op = Operation.createCustomContract({
    wasmHash: Buffer.from(CHANNEL_WASM_HASH, 'hex'),
    address: Address.fromString(buyerKP.publicKey()),
    salt,
    constructorArgs: [
      new Address(tokenContractId).toScVal(),
      new Address(buyerKP.publicKey()).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(commitmentRawPub)),
      new Address(merchantPublicKey).toScVal(),
      nativeToScVal(depositAtomic, { type: 'i128' }),
      nativeToScVal(Number(refundWaitingPeriod), { type: 'u32' }),
    ],
  });

  const acct = await server.getAccount(buyerKP.publicKey());
  const tx = new TransactionBuilder(acct, { fee: '10000', networkPassphrase })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(buyerKP);
  const send = await server.sendTransaction(prepared);
  if (send.status !== 'PENDING') {
    throw new Error(`Channel deploy failed: sendTransaction status=${send.status}`);
  }

  let txRes;
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    txRes = await server.getTransaction(send.hash);
    if (txRes.status !== 'NOT_FOUND') break;
  }
  if (!txRes || txRes.status !== 'SUCCESS') {
    throw new Error(`Channel deploy tx did not succeed: status=${txRes?.status || 'timeout'} hash=${send.hash}`);
  }

  const channelId = Address.fromScVal(txRes.returnValue).toString();
  return {
    channelId,
    deployTxHash: send.hash,
    ledger: txRes.ledger,
    tokenContractId,
    depositDecimal: String(depositDecimal),
    depositStroops: depositAtomic.toString(),
    network: STELLAR_TESTNET_CAIP2,
    wasmHash: CHANNEL_WASM_HASH,
  };
}
