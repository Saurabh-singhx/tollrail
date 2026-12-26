// Zero-Rust Stellar Testnet One-Way Payment Channel deployer & streaming helper
// for `@stellar/mpp/channel`. Uses the live Testnet one-way channel WASM directly
// via `Operation.createCustomContract` — no Rust/Cargo/Soroban CLI required.

import { randomBytes } from 'node:crypto';
import {
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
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

// Verified live on Stellar Testnet (liveUntilLedger >= 6,917,673; 11,881 bytes).
export const CHANNEL_WASM_HASH = 'f9b7fdf860ce427097226f45f72b336763ca55d46c967076a94eb9682d8c484b';

export async function deployPaymentChannel({
  buyerSecret,
  merchantPublicKey,
  tokenContractId = NATIVE_XLM_SAC,
  depositDecimal = '0.20',
  refundWaitingPeriod = 100,
  rpcUrl = DEFAULT_RPC_URL,
  networkPassphrase = STELLAR_TESTNET_PASSPHRASE,
} = {}) {
  const buyerKP = Keypair.fromSecret(buyerSecret);
  const server = new rpc.Server(rpcUrl);
  const depositAtomic = BigInt(decimalToStroops(String(depositDecimal), TOKEN_DECIMALS));
  const salt = randomBytes(32);

  const op = Operation.createCustomContract({
    wasmHash: Buffer.from(CHANNEL_WASM_HASH, 'hex'),
    address: Address.fromString(buyerKP.publicKey()),
    salt,
    constructorArgs: [
      new Address(tokenContractId).toScVal(),
      new Address(buyerKP.publicKey()).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(buyerKP.rawPublicKey())),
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
