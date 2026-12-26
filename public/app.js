// Tollrail Live Clearinghouse Dashboard, Playground & On-Chain getEvents Viewer (vanilla ES module).

let activeAsset = 'ALL';
let activeProto = 'all';
let activeTab = 'settlements';
let searchTerm = '';
let cachedEurcSac = '';
let cachedBuyerAddr = '';

let cachedSampleW = '';

function shortHash(val, head = 8, tail = 6) {
  if (!val || val.length <= head + tail + 1) return val || '—';
  return `${val.slice(0, head)}…${val.slice(-tail)}`;
}

function formatTime(iso) {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 19);
}

function el(tag, attrs = {}, text = null) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function assetClass(code) {
  const c = String(code || '').toUpperCase();
  if (c === 'EURC') return 'asset-eurc';
  if (c === 'XLM') return 'asset-xlm';
  if (c === 'USDC') return 'asset-usdc';
  return '';
}

function protoClass(proto) {
  return String(proto || '').startsWith('mpp') ? 'proto-mpp' : 'proto-x402';
}

function syncPlaygroundAssetOptions() {
  const assetSel = document.getElementById('pg-asset');
  const eurcOpt = assetSel.querySelector('option[value="EURC"]');
  if (eurcOpt) {
    eurcOpt.disabled = false;
    eurcOpt.title = 'Supported across x402 v2, MPP pull (sponsored), and MPP push';
  }
}

function resolvePlaygroundEndpoint(raw) {
  if (raw.includes('SAC_PLACEHOLDER')) {
    return raw.replace('SAC_PLACEHOLDER', cachedEurcSac || 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
  }
  if (raw.includes('W_PLACEHOLDER')) {
    return raw.replace('W_PLACEHOLDER', cachedSampleW || cachedBuyerAddr || '');
  }
  return raw;
}

async function runPlayground(dryRun) {
  const statusEl = document.getElementById('pg-status');
  const outWrap = document.getElementById('pg-output');
  const metaEl = document.getElementById('pg-meta');
  const jsonEl = document.getElementById('pg-json');
  const dryBtn = document.getElementById('pg-dry-btn');
  const payBtn = document.getElementById('pg-pay-btn');

  const protocol = document.getElementById('pg-protocol').value;
  const asset = document.getElementById('pg-asset').value;
  const endpoint = resolvePlaygroundEndpoint(document.getElementById('pg-endpoint').value);

  dryBtn.disabled = true;
  payBtn.disabled = true;
  statusEl.textContent = dryRun
    ? `Inspecting dual HTTP 402 challenge for ${endpoint}…`
    : `Executing live Stellar Testnet ${protocol} (${asset}) payment to ${endpoint}…`;
  statusEl.className = 'pg-status muted';

  try {
    const res = await fetch('/api/playground/pay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol, asset, endpoint, dryRun }),
    });
    const data = await res.json();
    outWrap.classList.remove('hidden');
    metaEl.replaceChildren();

    if (!res.ok) {
      statusEl.textContent = `Error: ${data.error || `HTTP ${res.status}`}`;
      statusEl.className = 'pg-status verify-err';
      jsonEl.textContent = JSON.stringify(data, null, 2);
      return;
    }

    if (dryRun) {
      statusEl.textContent = `402 Dry Run complete — zero funds spent (selected protocol: ${data.selectedProtocol}).`;
      statusEl.className = 'pg-status verify-ok';
      metaEl.append(el('span', { class: 'badge proto-x402' }, `x402: ${(data.x402Options || []).map((o) => `${o.amountDecimal} ${o.assetCode}`).join(' | ')}`));
      if (data.mppChallenge) {
        metaEl.append(el('span', { class: 'badge proto-mpp' }, `MPP: ${data.mppChallenge.amountDecimal} ${data.mppChallenge.assetCode} (${data.mppChallenge.mode})`));
      }
      jsonEl.textContent = JSON.stringify(data, null, 2);
      return;
    }

    statusEl.textContent = `Settled live on Stellar Testnet: ${data.amountDecimal} ${data.assetCode} via ${data.protocol}.`;
    statusEl.className = 'pg-status verify-ok';
    metaEl.append(el('span', { class: `badge ${protoClass(data.protocol)}` }, data.protocol));
    metaEl.append(el('span', { class: `badge ${assetClass(data.assetCode)}` }, `${data.amountDecimal} ${data.assetCode}`));
    if (data.ledger) metaEl.append(el('span', { class: 'mono muted' }, `Ledger ${data.ledger}`));
    if (data.feeStroops) metaEl.append(el('span', { class: 'mono asset-fee' }, `${data.feeStroops} stroops`));
    if (data.explorerUrl) {
      metaEl.append(
        el('a', { class: 'tx-link mono', href: data.explorerUrl, target: '_blank', rel: 'noopener noreferrer' }, `View TX ${shortHash(data.txHash, 8, 6)}`),
      );
    }
    jsonEl.textContent = JSON.stringify(data.data, null, 2);
    await refreshAll();
  } catch (err) {
    statusEl.textContent = `Request failed: ${err.message}`;
    statusEl.className = 'pg-status verify-err';
  } finally {
    dryBtn.disabled = false;
    payBtn.disabled = false;
  }
}

async function loadSummary() {
  const [sumRes, bdRes, healthRes] = await Promise.all([
    fetch('/api/index/summary'),
    fetch('/api/index/protocol-breakdown'),
    fetch('/health'),
  ]);
  if (!sumRes.ok) throw new Error(`Summary HTTP ${sumRes.status}`);
  const data = await sumRes.json();
  const bd = bdRes.ok ? await bdRes.json() : data;
  const health = healthRes.ok ? await healthRes.json() : {};

  cachedBuyerAddr = health.buyerAddress || '';
  cachedSampleW = health.sampleMuxedContractW || '';
  const eurcEntry = (data.acceptedAssets || []).find((a) => a.code === 'EURC');
  if (eurcEntry?.contractId) cachedEurcSac = eurcEntry.contractId;

  document.getElementById('kpi-count').textContent = String(data.totalSettlements ?? 0);
  const p = bd.protocols || data.protocols || {};
  const x402Count = p['x402-v2'] ?? 0;
  const mppPullCount = p['mpp-pull'] ?? 0;
  const mppPushCount = p['mpp-push'] ?? 0;
  document.getElementById('kpi-proto-split').textContent = `${x402Count} / ${mppPullCount} / ${mppPushCount}`;
  document.getElementById('kpi-volume').textContent = `${data.assets?.EURC?.volumeDecimal ?? '0'} EURC · ${data.assets?.XLM?.volumeDecimal ?? '0'} XLM`;
  document.getElementById('kpi-fees').textContent = `${data.totalFeeStroops ?? '0'} str (${data.totalFeeXlm ?? '0'} XLM)`;
  document.getElementById('kpi-latency').textContent = data.medianLatencyMs != null ? `${data.medianLatencyMs} ms` : '—';
  document.getElementById('kpi-guards').textContent = `${bd.blockedReplays ?? 0} blocked / ${bd.idempotentReplays ?? 0} cached`;

  const mppCount = mppPullCount + mppPushCount;
  const totalCount = x402Count + mppCount;
  const x402Pct = totalCount > 0 ? Math.round((x402Count / totalCount) * 100) : 50;
  const mppPct = totalCount > 0 ? 100 - x402Pct : 50;
  document.getElementById('seg-x402').style.width = `${x402Pct}%`;
  document.getElementById('seg-mpp').style.width = `${mppPct}%`;
  document.getElementById('mix-caption').textContent =
    totalCount > 0
      ? `x402 v2: ${x402Count} (${x402Pct}%) · MPP: ${mppCount} (${mppPct}%) · Proxy: ${p.proxy ?? 0}`
      : 'No settlements yet — use the Playground above or run npm run demo.';

  const registryRow = document.getElementById('registry-row');
  registryRow.replaceChildren();
  for (const asset of data.acceptedAssets || []) {
    const item = el('span', { class: 'meta-item' });
    item.append(el('span', { class: `badge ${assetClass(asset.code)}` }, asset.code));
    item.append(
      el(
        'a',
        {
          class: 'tx-link mono',
          href: `https://stellar.expert/explorer/testnet/contract/${asset.contractId}`,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        shortHash(asset.contractId, 8, 6),
      ),
    );
    registryRow.append(item);
  }

  document.getElementById('sponsor-label').textContent = data.feeSponsorAddress
    ? `Fee sponsor: ${shortHash(data.feeSponsorAddress, 6, 6)}`
    : '';

  const catalog = document.getElementById('catalog-grid');
  catalog.replaceChildren();
  for (const [route, meta] of Object.entries(data.endpoints || {})) {
    const card = el('div', { class: 'route-item' });
    card.append(el('div', { class: 'route-path mono' }, route));
    card.append(el('p', { class: 'route-desc' }, meta.description || meta.label));
    const prices = el('div', { class: 'route-prices mono' });
    prices.append(el('span', { class: 'asset-eurc' }, `${meta.EURC} EURC`));
    prices.append(el('span', { class: 'asset-xlm' }, `${meta.XLM} XLM`));
    prices.append(el('span', { class: 'proto-mpp' }, 'x402 + MPP'));
    card.append(prices);
    catalog.append(card);
  }
  for (const pr of data.proxyRoutes || []) {
    const card = el('div', { class: 'route-item' });
    card.append(el('div', { class: 'route-path mono' }, `PROXY ${pr.pathPrefix}/*`));
    card.append(el('p', { class: 'route-desc' }, pr.description || `Monetized proxy to ${pr.upstreamUrl}`));
    const prices = el('div', { class: 'route-prices mono' });
    if (pr.prices?.EURC) prices.append(el('span', { class: 'asset-eurc' }, `${pr.prices.EURC} EURC`));
    if (pr.prices?.XLM) prices.append(el('span', { class: 'asset-xlm' }, `${pr.prices.XLM} XLM`));
    prices.append(el('span', { class: 'proto-mpp' }, 'x402 + MPP'));
    card.append(prices);
    catalog.append(card);
  }
}

async function verifyTx(txHash, statusCell) {
  statusCell.replaceChildren(el('span', { class: 'muted' }, 'Checking RPC…'));
  try {
    const res = await fetch(`/api/index/verify/${encodeURIComponent(txHash)}`);
    const data = await res.json();
    if (!res.ok || !data.confirmed) {
      statusCell.replaceChildren(el('span', { class: 'verify-err mono' }, data.status || 'UNCONFIRMED'));
      return;
    }
    const label = `✓ L${data.ledger}${data.isFeeBump ? ' · feeBump' : ''}`;
    statusCell.replaceChildren(el('span', { class: 'verify-ok mono', title: `Fee charged: ${data.feeChargedXlm} XLM` }, label));
  } catch {
    statusCell.replaceChildren(el('span', { class: 'verify-err' }, 'RPC error'));
  }
}

async function loadSettlements() {
  const params = new URLSearchParams();
  if (activeAsset !== 'ALL') params.set('asset', activeAsset);
  if (activeProto !== 'all') params.set('protocol', activeProto);
  if (searchTerm) params.set('q', searchTerm);

  const res = await fetch(`/api/index/settlements?${params.toString()}`);
  if (!res.ok) throw new Error(`Settlements HTTP ${res.status}`);
  const data = await res.json();

  const tbody = document.getElementById('settlements-body');
  tbody.replaceChildren();

  if (!data.items || data.items.length === 0) {
    const tr = el('tr');
    tr.append(el('td', { colspan: 10, class: 'empty' }, 'No matching settlements found.'));
    tbody.append(tr);
    return;
  }

  for (const row of data.items) {
    const tr = el('tr');
    tr.append(el('td', { class: 'mono muted' }, formatTime(row.settledAt)));
    const protoTd = el('td');
    protoTd.append(el('span', { class: `badge ${protoClass(row.protocol)}` }, row.protocol || 'x402-v2'));
    tr.append(protoTd);
    const assetTd = el('td');
    assetTd.append(el('span', { class: `badge ${assetClass(row.assetCode)}` }, row.assetCode));
    tr.append(assetTd);
    tr.append(el('td', { class: 'mono' }, `${row.amountDecimal} ${row.assetCode}`));
    tr.append(el('td', { class: 'mono muted' }, shortHash(row.route || '—', 24, 8)));
    tr.append(el('td', { class: 'mono' }, row.ledger != null ? String(row.ledger) : '—'));
    tr.append(el('td', { class: 'mono asset-fee' }, row.feeStroops != null ? `${row.feeStroops} str` : '—'));
    tr.append(el('td', { class: 'mono muted' }, row.latencyMs != null ? `${row.latencyMs} ms` : '—'));
    const txTd = el('td');
    if (row.txHash) {
      txTd.append(
        el('a', { class: 'tx-link mono', href: row.explorerUrl || `https://stellar.expert/explorer/testnet/tx/${row.txHash}`, target: '_blank', rel: 'noopener noreferrer' }, shortHash(row.txHash, 8, 6)),
      );
    } else {
      txTd.textContent = '—';
    }
    tr.append(txTd);
    const verifyTd = el('td');
    if (row.txHash) {
      const btn = el('button', { type: 'button', class: 'btn-verify' }, 'Verify');
      btn.addEventListener('click', () => verifyTx(row.txHash, verifyTd));
      verifyTd.append(btn);
    } else {
      verifyTd.textContent = '—';
    }
    tr.append(verifyTd);
    tbody.append(tr);
  }
}

async function loadOnChainEvents() {
  const sumEl = document.getElementById('onchain-summary');
  const tbody = document.getElementById('onchain-body');
  sumEl.textContent = 'Scanning Soroban RPC getEvents…';
  tbody.replaceChildren(el('tr', {}, null));
  tbody.firstChild.append(el('td', { colspan: 8, class: 'empty' }, 'Querying live Testnet SAC transfer events…'));

  try {
    const res = await fetch('/api/index/onchain?lookback=2000&limit=100');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    sumEl.textContent = `${data.onChainCount} events · ${data.matchedTollrailCount} matched Tollrail · EURC ${data.eurcTransfers} / XLM ${data.xlmTransfers}`;
    tbody.replaceChildren();
    if (!data.events || data.events.length === 0) {
      const tr = el('tr');
      tr.append(el('td', { colspan: 8, class: 'empty' }, 'No SAC transfer events found in the last 2,000 ledgers.'));
      tbody.append(tr);
      return;
    }

    for (const ev of data.events) {
      const tr = el('tr');
      tr.append(el('td', { class: 'mono' }, ev.ledger != null ? String(ev.ledger) : '—'));
      tr.append(el('td', { class: 'mono muted' }, formatTime(ev.ledgerClosedAt)));
      const aTd = el('td');
      aTd.append(el('span', { class: `badge ${assetClass(ev.assetCode)}` }, ev.assetCode));
      tr.append(aTd);
      tr.append(el('td', { class: 'mono' }, `${ev.amountDecimal} ${ev.assetCode}`));
      tr.append(el('td', { class: 'mono muted' }, shortHash(ev.from, 6, 4)));
      tr.append(el('td', { class: 'mono muted' }, shortHash(ev.to, 6, 4)));
      const txTd = el('td');
      if (ev.txHash) {
        txTd.append(el('a', { class: 'tx-link mono', href: ev.explorerUrl, target: '_blank', rel: 'noopener noreferrer' }, shortHash(ev.txHash, 8, 6)));
      } else {
        txTd.textContent = '—';
      }
      tr.append(txTd);
      const recTd = el('td');
      recTd.append(
        ev.matchedTollrail
          ? el('span', { class: 'badge badge-matched' }, `Matched · ${ev.protocol || 'tollrail'}`)
          : el('span', { class: 'badge badge-external' }, 'External'),
      );
      tr.append(recTd);
      tbody.append(tr);
    }
  } catch (err) {
    sumEl.textContent = `RPC error: ${err.message}`;
    tbody.replaceChildren();
    const tr = el('tr');
    tr.append(el('td', { colspan: 8, class: 'empty verify-err' }, err.message));
    tbody.append(tr);
  }
}

function switchTab(tab) {
  activeTab = tab;
  for (const btn of document.querySelectorAll('.tab-btn')) {
    const isActive = btn.dataset.tab === tab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  }
  document.getElementById('tab-settlements').classList.toggle('hidden', tab !== 'settlements');
  document.getElementById('settlements-controls').classList.toggle('hidden', tab !== 'settlements');
  document.getElementById('tab-onchain').classList.toggle('hidden', tab !== 'onchain');
  document.getElementById('onchain-controls').classList.toggle('hidden', tab !== 'onchain');
  if (tab === 'onchain') loadOnChainEvents();
}

async function refreshAll() {
  const statusEl = document.getElementById('net-status');
  try {
    await Promise.all([loadSummary(), loadSettlements()]);
    if (activeTab === 'onchain') await loadOnChainEvents();
    statusEl.lastChild.textContent = ' Stellar Testnet · Protocol 30';
  } catch (err) {
    statusEl.lastChild.textContent = ` Connection issue (${err.message})`;
  }
}

document.getElementById('pg-protocol').addEventListener('change', syncPlaygroundAssetOptions);
document.getElementById('pg-dry-btn').addEventListener('click', () => runPlayground(true));
document.getElementById('pg-pay-btn').addEventListener('click', () => runPlayground(false));
document.getElementById('refresh-btn').addEventListener('click', refreshAll);
document.getElementById('onchain-refresh-btn').addEventListener('click', loadOnChainEvents);

for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}
for (const chip of document.querySelectorAll('.chip')) {
  chip.addEventListener('click', () => {
    for (const c of document.querySelectorAll('.chip')) c.classList.remove('active');
    chip.classList.add('active');
    activeAsset = chip.dataset.asset || 'ALL';
    loadSettlements();
  });
}
for (const pchip of document.querySelectorAll('.pchip')) {
  pchip.addEventListener('click', () => {
    for (const c of document.querySelectorAll('.pchip')) c.classList.remove('active');
    pchip.classList.add('active');
    activeProto = pchip.dataset.proto || 'all';
    loadSettlements();
  });
}

let searchTimer = null;
document.getElementById('search-input').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTerm = e.target.value.trim();
    loadSettlements();
  }, 180);
});

syncPlaygroundAssetOptions();
refreshAll();
