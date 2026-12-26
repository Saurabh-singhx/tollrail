#!/usr/bin/env node
// Tollrail auto-negotiating dual-protocol CLI checkout client.
// Usage: node bin/tollrail-pay.js <url> [--protocol auto|x402|mpp-pull|mpp-push] [--asset EURC|XLM|USDC] [--max-spend 0.50] [--allow-host localhost] [--idempotency-key <key>] [--dry-run] [--json]

import { payEndpoint } from '../src/cli.js';

function parseArgs(argv) {
  const args = {
    url: null,
    protocol: 'auto',
    asset: 'EURC',
    maxSpend: '0.50',
    dailyLimit: '5.00',
    allowHosts: [],
    idempotencyKey: null,
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--protocol') args.protocol = argv[++i];
    else if (a === '--asset') args.asset = argv[++i];
    else if (a === '--max-spend') args.maxSpend = argv[++i];
    else if (a === '--daily-limit') args.dailyLimit = argv[++i];
    else if (a === '--allow-host') args.allowHosts.push(...String(argv[++i] || '').split(',').filter(Boolean));
    else if (a === '--idempotency-key') args.idempotencyKey = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--json') args.json = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (!a.startsWith('-') && !args.url) args.url = a;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.url) {
  console.log(`Usage: tollrail-pay <url> [options]

Options:
  --protocol <auto|x402|mpp-pull|mpp-push>  Payment protocol (default: auto)
  --asset <EURC|XLM|USDC>                   Preferred SEP-41 asset for x402 (default: EURC)
  --max-spend <amount>                      Per-call spend cap (default: 0.50)
  --daily-limit <amount>                    Daily spend cap per asset (default: 5.00)
  --allow-host <host,...>                   Restrict payments to allowed hostnames
  --idempotency-key <key>                   Safe retry key to prevent double-charging
  --dry-run                                 Inspect dual 402 x402 + MPP terms without paying
  --json                                    Emit machine-readable JSON for AI agent pipelines`);
  process.exit(args.help ? 0 : 1);
}

payEndpoint(args.url, {
  protocol: args.protocol,
  asset: args.asset,
  maxSpend: args.maxSpend,
  dailyLimit: args.dailyLimit,
  allowHosts: args.allowHosts,
  idempotencyKey: args.idempotencyKey,
  dryRun: args.dryRun,
})
  .then((res) => {
    if (args.json) {
      // Strip raw signed headers from default JSON output to keep logs clean.
      const { authorizationHeader: _a, paymentSigHeader: _p, ...clean } = res;
      console.log(JSON.stringify(clean, null, 2));
      return;
    }
    if (res.dryRun) {
      console.log(`402 Dry Run (selected protocol: ${res.selectedProtocol})`);
      console.log('  x402 v2 options:', (res.x402Options || []).map((o) => `${o.amountDecimal} ${o.assetCode}`).join(' | ') || 'none');
      console.log('  MPP challenge:  ', res.mppChallenge ? `${res.mppChallenge.amountDecimal} ${res.mppChallenge.assetCode} (mode=${res.mppChallenge.mode})` : 'none');
      return;
    }
    if (!res.paid) {
      console.log(`HTTP ${res.status} (no payment required)`);
      console.log(JSON.stringify(res.data, null, 2));
      return;
    }
    console.log(`PAID ${res.amountDecimal} ${res.assetCode} via ${res.protocol}${res.idempotentReplay ? ' (idempotent cached replay)' : ''}`);
    console.log(`TX:       ${res.txHash}`);
    console.log(`Explorer: ${res.explorerUrl}`);
    console.log('Response:', JSON.stringify(res.data, null, 2));
  })
  .catch((err) => {
    console.error(args.json ? JSON.stringify({ error: err.message }) : `Error: ${err.message}`);
    process.exitCode = 1;
  });
