// Isolated @stellar/mpp bridge loaded from ../mpp-runtime/node_modules so @stellar/mpp@0.7.1
// runs with @stellar/stellar-sdk@16.4.1 + mppx@0.6.29 (Protocol 30 Bell compatible) alongside
// root @x402/stellar@2.35.0 (@stellar/stellar-sdk@17.5.0) with zero conflicts.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_RPC_URL,
  MPP_REPLAY_FILE,
  PROJECT_ROOT,
  STELLAR_TESTNET_CAIP2,
  TOKEN_DECIMALS,
} from './config.js';

let cachedMods = null;
async function loadMppMods() {
  if (cachedMods) return cachedMods;
  const base = join(PROJECT_ROOT, 'mpp-runtime', 'node_modules', '@stellar', 'mpp', 'dist');
  const srvUrl = pathToFileURL(join(base, 'charge', 'server', 'index.js')).href;
  const cliUrl = pathToFileURL(join(base, 'charge', 'client', 'index.js')).href;
  const [srv, cli] = await Promise.all([import(srvUrl), import(cliUrl)]);
  const mppxModUrl = pathToFileURL(
    join(PROJECT_ROOT, 'mpp-runtime', 'node_modules', 'mppx', 'dist', 'index.js'),
  ).href;
  const mppx = await import(mppxModUrl);
  cachedMods = { srv, cli, mppx };
  return cachedMods;
}

/**
 * File-backed atomic Store implementing mppx's Store contract (get/put/delete/update).
 * Single-process linearizable compare-and-set persisted to disk.
 */
export function createPersistentMppStore(filePath = MPP_REPLAY_FILE) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  let map = new Map();
  if (existsSync(filePath)) {
    try {
      const obj = JSON.parse(readFileSync(filePath, 'utf8'));
      if (obj && typeof obj === 'object') {
        map = new Map(Object.entries(obj));
      }
    } catch {
      map = new Map();
    }
  }

  function flush() {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const obj = Object.fromEntries(map.entries());
    writeFileSync(filePath, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, value) {
      map.set(key, value);
      flush();
    },
    async delete(key) {
      const existed = map.delete(key);
      if (existed) flush();
    },
    async update(key, updater) {
      const current = map.has(key) ? map.get(key) : null;
      const next = await updater(current);
      if (next && typeof next === 'object' && 'op' in next) {
        if (next.op === 'set') {
          map.set(key, next.value);
          flush();
        } else if (next.op === 'delete') {
          if (map.delete(key)) flush();
        }
        return next.result;
      }
      if (next === null || next === undefined) {
        map.delete(key);
      } else {
        map.set(key, next);
      }
      flush();
      return next;
    },
  };
}

export async function createMppGateway({
  recipient,
  currency,
  feePayerSecret,
  secretKey = process.env.MPP_CHALLENGE_SECRET || randomBytes(32).toString('hex'),
  rpcUrl = DEFAULT_RPC_URL,
  network = STELLAR_TESTNET_CAIP2,
  storeFile = MPP_REPLAY_FILE,
  store: sharedStore = null,
}) {
  const { srv } = await loadMppMods();
  const store = sharedStore || createPersistentMppStore(storeFile);

  const sponsored = srv.Mppx.create({
    secretKey,
    methods: [
      srv.stellar.charge({
        recipient,
        currency,
        decimals: TOKEN_DECIMALS,
        network,
        rpcUrl,
        feePayer: { envelopeSigner: feePayerSecret },
        store,
      }),
    ],
  });

  const direct = srv.Mppx.create({
    secretKey,
    methods: [
      srv.stellar.charge({
        recipient,
        currency,
        decimals: TOKEN_DECIMALS,
        network,
        rpcUrl,
        allowUnsignedPush: true,
        store,
      }),
    ],
  });

  return {
    recipient,
    currency,
    network,
    async issueChallenge(webRequest, { amountDecimal, description, externalId, mode = 'pull' }) {
      const engine = mode === 'push' ? direct : sponsored;
      const handler = engine.charge({ amount: String(amountDecimal), description, externalId });
      const result = await handler(webRequest);
      if (result.status === 402) {
        return {
          status: 402,
          wwwAuthenticate: result.challenge.headers.get('www-authenticate'),
          response: result.challenge,
        };
      }
      return { status: 200, withReceipt: result.withReceipt };
    },

    async verifyAndSettle(webRequest, { amountDecimal, description, externalId, mode = 'pull' }) {
      const engine = mode === 'push' ? direct : sponsored;
      const handler = engine.charge({ amount: String(amountDecimal), description, externalId });
      const result = await handler(webRequest);
      if (result.status === 402) {
        return {
          ok: false,
          status: 402,
          wwwAuthenticate: result.challenge.headers.get('www-authenticate'),
          body: await result.challenge.text(),
        };
      }
      const wrapped = result.withReceipt(new Response('{}', { status: 200 }));
      const receiptHeader = wrapped.headers.get('payment-receipt');
      return {
        ok: true,
        receiptHeader,
        withReceipt: result.withReceipt,
      };
    },
  };
}

/**
 * Inspects an Authorization: Payment header to determine whether it carries a
 * pull-mode ("transaction") or push-mode ("hash"/"signedHash") MPP credential.
 */
export function detectMppCredentialMode(authHeader) {
  return extractMppCredentialInfo(authHeader).mode;
}

/**
 * Safely parses an MPP Authorization: Payment header without throwing on garbage input.
 */
export function extractMppCredentialInfo(authHeader) {
  if (!authHeader || !/^Payment\s+/i.test(authHeader)) {
    return { validShape: false, mode: 'pull', currency: null };
  }
  try {
    const token = authHeader.replace(/^Payment\s+/i, '').trim();
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object' || !decoded.payload) {
      return { validShape: false, mode: 'pull', currency: null };
    }
    const credType = decoded?.payload?.type;
    const mode = credType === 'hash' || credType === 'signedHash' ? 'push' : 'pull';
    let currency = null;
    if (decoded?.challenge?.request) {
      try {
        const reqObj = typeof decoded.challenge.request === 'string'
          ? JSON.parse(Buffer.from(decoded.challenge.request, 'base64url').toString('utf8'))
          : decoded.challenge.request;
        currency = typeof reqObj?.currency === 'string' ? reqObj.currency : null;
      } catch {
        currency = null;
      }
    }
    return { validShape: true, mode, currency };
  } catch {
    return { validShape: false, mode: 'pull', currency: null };
  }
}

export function decodeMppReceipt(receiptHeader) {
  if (!receiptHeader) return null;
  try {
    return JSON.parse(Buffer.from(receiptHeader.trim(), 'base64url').toString('utf8'));
  } catch {
    try {
      return JSON.parse(Buffer.from(receiptHeader.trim(), 'base64').toString('utf8'));
    } catch {
      return null;
    }
  }
}

/**
 * Builds a real MPP Authorization: Payment header for a WWW-Authenticate: Payment challenge
 * using @stellar/mpp/charge/client (mode: 'pull' sponsored or 'push' self-broadcast).
 */
export async function createMppAuthorization({
  wwwAuthenticate,
  secretKey,
  mode = 'pull',
  rpcUrl = DEFAULT_RPC_URL,
  requestUrl = 'http://127.0.0.1:4020/',
}) {
  const { cli, mppx } = await loadMppMods();
  const method = cli.stellar.charge({
    secretKey,
    mode,
    rpcUrl,
    decimals: TOKEN_DECIMALS,
  });

  const challenge = mppx.Challenge.deserialize(wwwAuthenticate);
  const credential = await method.createCredential({ challenge });
  const authorization =
    typeof credential === 'string' ? credential : mppx.Credential.serialize(credential);
  return { authorization, credential, challenge, requestUrl };
}

let cachedChannelMods = null;
async function loadMppChannelMods() {
  if (cachedChannelMods) return cachedChannelMods;
  const base = join(PROJECT_ROOT, 'mpp-runtime', 'node_modules', '@stellar', 'mpp', 'dist');
  const srvUrl = pathToFileURL(join(base, 'channel', 'server', 'index.js')).href;
  const cliUrl = pathToFileURL(join(base, 'channel', 'client', 'index.js')).href;
  const mppxModUrl = pathToFileURL(
    join(PROJECT_ROOT, 'mpp-runtime', 'node_modules', 'mppx', 'dist', 'index.js'),
  ).href;
  const [srv, cli, mppx] = await Promise.all([import(srvUrl), import(cliUrl), import(mppxModUrl)]);
  cachedChannelMods = { srv, cli, mppx };
  return cachedChannelMods;
}

/**
 * Creates a server-side `@stellar/mpp/channel` gateway bound to a deployed one-way
 * payment channel contract on Stellar Testnet.
 */
export async function createMppChannelGateway({
  channelAddress,
  commitmentPublicKey,
  recipient,
  currency,
  feePayerSecret,
  secretKey = process.env.MPP_CHALLENGE_SECRET || randomBytes(32).toString('hex'),
  rpcUrl = DEFAULT_RPC_URL,
  network = STELLAR_TESTNET_CAIP2,
  storeFile = MPP_REPLAY_FILE,
  store: sharedStore = null,
}) {
  const { srv } = await loadMppChannelMods();
  const store = sharedStore || createPersistentMppStore(storeFile);
  const engine = srv.Mppx.create({
    secretKey,
    methods: [
      srv.stellar.channel({
        channel: channelAddress,
        commitmentKey: commitmentPublicKey,
        recipient,
        currency,
        decimals: TOKEN_DECIMALS,
        network,
        rpcUrl,
        feePayer: feePayerSecret ? { envelopeSigner: feePayerSecret } : undefined,
        store,
      }),
    ],
  });

  return {
    channelAddress,
    async handle(webRequest, { amountDecimal, description }) {
      const handler = engine.channel({ amount: String(amountDecimal), description });
      const result = await handler(webRequest);
      if (result.status === 402) {
        return {
          ok: false,
          status: 402,
          wwwAuthenticate: result.challenge.headers.get('www-authenticate'),
          body: await result.challenge.text(),
        };
      }
      const wrapped = result.withReceipt(new Response('{}', { status: 200 }));
      return {
        ok: true,
        status: 200,
        receiptHeader: wrapped.headers.get('payment-receipt'),
      };
    },
  };
}

/**
 * Creates a client-side `@stellar/mpp/channel` voucher or close credential
 * (`action: 'voucher' | 'close'`) signed off-chain with the funder commitment key.
 */
export async function createMppChannelCredential({
  wwwAuthenticate,
  commitmentSecret,
  action = 'voucher',
  cumulativeAmount = undefined,
  allowedChannels = [],
  rpcUrl = DEFAULT_RPC_URL,
  store = null,
}) {
  const { cli, mppx } = await loadMppChannelMods();
  const method = cli.stellar.channel({
    commitmentSecret,
    rpcUrl,
    decimals: TOKEN_DECIMALS,
    ...(allowedChannels.length > 0 ? { allowedChannels } : {}),
    ...(store ? { store } : {}),
  });
  const challenge = mppx.Challenge.deserialize(wwwAuthenticate);
  const context = { action, ...(cumulativeAmount !== undefined ? { cumulativeAmount: String(cumulativeAmount) } : {}) };
  const credential = await method.createCredential({ challenge, context });
  const authorization =
    typeof credential === 'string' ? credential : mppx.Credential.serialize(credential);
  return { authorization, credential, challenge };
}
