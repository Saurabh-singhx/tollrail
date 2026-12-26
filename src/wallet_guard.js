// Fail-closed wallet-side safety guard invoked before every client signing step
// (CLI `tollrail-pay`, Stellar CLI plugin `stellar pay`, MCP v2 tools, and Playground).
// Guards against:
//   1. Accidental Mainnet (`stellar:pubnet`) signing unless explicitly enabled
//   2. Unlisted/unexpected asset contracts
//   3. Recipient mismatches when a merchant address is pinned
//   4. Zero/negative/unbounded payment amounts (> maxSpend)
//   5. Expired Soroban authorization ledger windows
//   6. Nested/unexpected Soroban sub-invocations inside pre-sign auth entries

import { STELLAR_TESTNET_CAIP2, TOKEN_DECIMALS, decimalToStroops } from './config.js';

export const STELLAR_PUBNET_CAIP2 = 'stellar:pubnet';

export class WalletGuardError extends Error {
  constructor(code, message, details = {}) {
    super(`[WALLET_GUARD:${code}] ${message}`);
    this.name = 'WalletGuardError';
    this.code = code;
    this.details = details;
  }
}

export function isMainnetAllowed(explicitFlag = false) {
  return Boolean(explicitFlag) || String(process.env.TOLLRAIL_ALLOW_MAINNET || '') === '1';
}

export function assertNetworkAllowed(network, { allowMainnet = false, expectedNetwork = null } = {}) {
  const net = String(network || '').trim().toLowerCase();
  if (!net) {
    throw new WalletGuardError('NETWORK_MISSING', 'Refusing to sign: payment challenge omits network identifier.');
  }
  if (net === STELLAR_PUBNET_CAIP2 || net.includes('pubnet') || net.includes('mainnet')) {
    if (!isMainnetAllowed(allowMainnet)) {
      throw new WalletGuardError(
        'MAINNET_BLOCKED',
        `Fail-closed: refusing to sign on ${net} without --allow-mainnet or TOLLRAIL_ALLOW_MAINNET=1.`,
        { network: net },
      );
    }
  }
  if (expectedNetwork && net !== String(expectedNetwork).toLowerCase()) {
    throw new WalletGuardError(
      'NETWORK_MISMATCH',
      `Challenge network "${net}" does not match expected "${expectedNetwork}".`,
      { expected: expectedNetwork, actual: net },
    );
  }
  return true;
}

export function assertSafeChallenge({
  network = STELLAR_TESTNET_CAIP2,
  assetContract = null,
  allowedAssets = null,
  payTo = null,
  expectedPayTo = null,
  amountAtomic = null,
  maxSpendDecimal = null,
  decimals = TOKEN_DECIMALS,
  expirationLedger = null,
  latestLedger = null,
  allowMainnet = false,
} = {}) {
  assertNetworkAllowed(network, { allowMainnet });

  if (allowedAssets && allowedAssets.length > 0) {
    if (!assetContract || !allowedAssets.includes(assetContract)) {
      throw new WalletGuardError(
        'ASSET_NOT_ALLOWED',
        `Asset contract "${String(assetContract || 'missing')}" is not in wallet allowlist.`,
        { assetContract, allowedAssets },
      );
    }
  }

  if (expectedPayTo && payTo !== expectedPayTo) {
    throw new WalletGuardError(
      'RECIPIENT_MISMATCH',
      `Challenge recipient "${String(payTo || 'missing')}" does not match pinned merchant "${expectedPayTo}".`,
      { expected: expectedPayTo, actual: payTo },
    );
  }

  let amountBig;
  try {
    amountBig = BigInt(String(amountAtomic ?? '0'));
  } catch {
    throw new WalletGuardError('INVALID_AMOUNT', `Invalid atomic payment amount: "${String(amountAtomic)}"`);
  }
  if (amountBig <= 0n) {
    throw new WalletGuardError('NON_POSITIVE_AMOUNT', `Payment amount must be > 0 stroops (got ${amountBig}).`);
  }

  if (maxSpendDecimal !== null && maxSpendDecimal !== undefined) {
    const capBig = BigInt(decimalToStroops(String(maxSpendDecimal), decimals));
    if (amountBig > capBig) {
      throw new WalletGuardError(
        'SPEND_CAP_EXCEEDED',
        `Payment amount ${amountBig} stroops exceeds max-spend cap ${capBig} stroops (${maxSpendDecimal}).`,
        { amountStroops: amountBig.toString(), capStroops: capBig.toString() },
      );
    }
  }

  if (expirationLedger !== null && expirationLedger !== undefined && latestLedger !== null && latestLedger !== undefined) {
    const exp = Number(expirationLedger);
    const cur = Number(latestLedger);
    if (!Number.isFinite(exp) || exp <= cur) {
      throw new WalletGuardError(
        'EXPIRED_LEDGER',
        `Authorization expiration ledger (${exp}) is not ahead of current ledger (${cur}).`,
        { expirationLedger: exp, latestLedger: cur },
      );
    }
  }

  return { ok: true };
}

/**
 * Inspects plain or SDK Soroban authorization entries before signing.
 * Blocks any nested sub-invocations (`subInvocations.length > 0`) and validates
 * target contract + function name when expected values are provided.
 */
export function assertSafeSorobanAuthEntries(
  authEntries = [],
  { expectedContract = null, expectedFunction = null, allowSubInvocations = false } = {},
) {
  if (!Array.isArray(authEntries)) {
    throw new WalletGuardError('INVALID_AUTH_ENTRIES', 'Auth entries must be an array.');
  }

  for (let i = 0; i < authEntries.length; i++) {
    const entry = authEntries[i];
    const root = typeof entry?.rootInvocation === 'function' ? entry.rootInvocation() : entry?.rootInvocation;
    if (!root) continue;

    const subInvocations = typeof root.subInvocations === 'function'
      ? root.subInvocations()
      : (Array.isArray(root.subInvocations) ? root.subInvocations : []);
    if (!allowSubInvocations && subInvocations.length > 0) {
      throw new WalletGuardError(
        'HIDDEN_SUB_INVOCATION',
        `Auth entry #${i} contains ${subInvocations.length} unexpected nested sub-invocation(s).`,
        { index: i, subInvocationCount: subInvocations.length },
      );
    }

    const fnName = typeof root.functionName === 'string'
      ? root.functionName
      : (typeof root.function?.contractFn?.functionName === 'function'
          ? String(root.function.contractFn.functionName())
          : (root.function?.contractFn?.functionName?.toString?.() ?? null));

    const contractId = typeof root.contractId === 'string'
      ? root.contractId
      : (root.function?.contractFn?.contractAddress ?? null);

    if (expectedContract && contractId && contractId !== expectedContract) {
      throw new WalletGuardError(
        'CONTRACT_MISMATCH',
        `Auth entry #${i} targets unexpected contract "${contractId}" (expected "${expectedContract}").`,
        { expected: expectedContract, actual: contractId },
      );
    }
    if (expectedFunction && fnName && fnName !== expectedFunction) {
      throw new WalletGuardError(
        'FUNCTION_MISMATCH',
        `Auth entry #${i} invokes unexpected function "${fnName}" (expected "${expectedFunction}").`,
        { expected: expectedFunction, actual: fnName },
      );
    }
  }

  return { ok: true, inspected: authEntries.length };
}
