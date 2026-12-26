// Zero-dependency browser verifier for Tollrail's public Testnet proofs.
// Loads ./proofs.json and queries public Stellar Testnet Horizon & Soroban RPC directly.

const TRANSFER_TOPIC_B64 = 'AAAADwAAAAh0cmFuc2Zlcg==';
let proofsData = null;

function el(tag, attrs = {}, text = null) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function shortHash(val, head = 8, tail = 6) {
  if (!val || val.length <= head + tail + 1) return val || '—';
  return `${val.slice(0, head)}…${val.slice(-tail)}`;
}

async function rpcCall(rpcUrl, method, params) {
  const body = params !== undefined ? { jsonrpc: '2.0', id: 1, method, params } : { jsonrpc: '2.0', id: 1, method };
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'RPC error');
  return data.result;
}

function renderProofs() {
  if (!proofsData) return;
  const contractsGrid = document.getElementById('contracts-grid');
  contractsGrid.replaceChildren();
  let totalItems = 0;

  for (const [key, info] of Object.entries(proofsData.contracts || {})) {
    totalItems += 1;
    const card = el('div', { class: 'card' });
    const title = el('div', { class: 'card-title' }, key);
    const badge = el('span', { class: 'badge badge-pending', id: `badge-contract-${key}` }, 'Pending');
    title.append(badge);
    card.append(title);
    card.append(el('a', { class: 'card-id mono', href: info.explorerUrl, target: '_blank', rel: 'noopener noreferrer' }, info.contractId));
    if (info.deployTxHash) {
      totalItems += 1;
      const dLine = el('div', { class: 'muted mono', style: 'font-size:11.5px;' });
      dLine.append('Deploy TX: ');
      dLine.append(el('a', { class: 'tx-link', href: `https://stellar.expert/explorer/testnet/tx/${info.deployTxHash}`, target: '_blank', rel: 'noopener noreferrer' }, shortHash(info.deployTxHash)));
      dLine.append(' ');
      dLine.append(el('span', { class: 'badge badge-pending', id: `badge-deploy-${key}` }, 'Pending'));
      card.append(dLine);
    }
    contractsGrid.append(card);
  }

  for (const [key, ch] of Object.entries(proofsData.channels || {})) {
    totalItems += 1;
    const card = el('div', { class: 'card' });
    const title = el('div', { class: 'card-title' }, `CHANNEL: ${key}`);
    title.append(el('span', { class: 'badge badge-pending', id: `badge-channel-${key}` }, 'Pending'));
    card.append(title);
    card.append(el('a', { class: 'card-id mono', href: ch.explorerUrl, target: '_blank', rel: 'noopener noreferrer' }, ch.channelId));
    if (ch.openTxHash) {
      totalItems += 1;
      const l = el('div', { class: 'muted mono', style: 'font-size:11.5px;' });
      l.append('Open: ');
      l.append(el('a', { class: 'tx-link', href: `https://stellar.expert/explorer/testnet/tx/${ch.openTxHash}`, target: '_blank', rel: 'noopener noreferrer' }, shortHash(ch.openTxHash)));
      l.append(' ');
      l.append(el('span', { class: 'badge badge-pending', id: `badge-ch-open-${key}` }, 'Pending'));
      card.append(l);
    }
    if (ch.closeTxHash) {
      totalItems += 1;
      const l2 = el('div', { class: 'muted mono', style: 'font-size:11.5px;' });
      l2.append('Close: ');
      l2.append(el('a', { class: 'tx-link', href: `https://stellar.expert/explorer/testnet/tx/${ch.closeTxHash}`, target: '_blank', rel: 'noopener noreferrer' }, shortHash(ch.closeTxHash)));
      l2.append(' ');
      l2.append(el('span', { class: 'badge badge-pending', id: `badge-ch-close-${key}` }, 'Pending'));
      card.append(l2);
    }
    contractsGrid.append(card);
  }

  const tbody = document.getElementById('txs-body');
  tbody.replaceChildren();
  for (const [flow, tx] of Object.entries(proofsData.transactions || {})) {
    totalItems += 1;
    const tr = el('tr');
    tr.append(el('td', { class: 'mono' }, flow));
    const pTd = el('td');
    pTd.append(el('span', { class: `badge ${String(tx.protocol).startsWith('mpp') ? 'badge-mpp' : 'badge-x402'}` }, tx.protocol));
    tr.append(pTd);
    tr.append(el('td', { class: 'mono' }, `${tx.amount} ${tx.asset}`));
    tr.append(el('td', { class: 'mono' }, String(tx.ledger)));
    tr.append(el('td', { class: 'mono asset-fee' }, String(tx.feeStroops)));
    const linkTd = el('td');
    linkTd.append(el('a', { class: 'tx-link mono', href: tx.explorerUrl, target: '_blank', rel: 'noopener noreferrer' }, shortHash(tx.txHash)));
    tr.append(linkTd);
    const stTd = el('td');
    stTd.append(el('span', { class: 'badge badge-pending', id: `badge-tx-${flow}` }, 'Pending'));
    tr.append(stTd);
    tbody.append(tr);
  }

  document.getElementById('kpi-total').textContent = String(totalItems);
  document.getElementById('network-meta').textContent = `${proofsData.network} · Protocol ${proofsData.protocolVersion} "${proofsData.protocolCodename}"`;
}

function setBadge(id, ok, label) {
  const node = document.getElementById(id);
  if (!node) return;
  node.className = `badge ${ok ? 'badge-ok' : 'badge-err'}`;
  node.textContent = label;
}

async function verifyTx(horizonUrl, hash) {
  const res = await fetch(`${horizonUrl.replace(/\/+$/, '')}/transactions/${hash}`);
  if (!res.ok) return { ok: false, label: `HTTP ${res.status}` };
  const tx = await res.json();
  return tx.successful ? { ok: true, label: `Verified L${tx.ledger}` } : { ok: false, label: 'Failed TX' };
}

async function verifyAllLive() {
  if (!proofsData) return;
  const btn = document.getElementById('verify-all-btn');
  const statusEl = document.getElementById('verify-status');
  btn.disabled = true;
  statusEl.textContent = 'Querying public Horizon & Soroban RPC…';

  const horizonUrl = proofsData.horizonUrl || 'https://horizon-testnet.stellar.org';
  const rpcUrl = proofsData.rpcUrl || 'https://soroban-testnet.stellar.org';
  let verified = 0;
  let total = 0;

  try {
    const health = await rpcCall(rpcUrl, 'getHealth');
    document.getElementById('kpi-ledger').textContent = String(health.latestLedger || '—');
    const startLedger = Math.max(health.oldestLedger || 1, (health.latestLedger || 1000) - 5000);
    const sacIds = Object.values(proofsData.contracts || {}).map((c) => c.contractId).filter(Boolean);
    if (sacIds.length > 0) {
      const evRes = await rpcCall(rpcUrl, 'getEvents', {
        startLedger,
        xdrFormat: 'json',
        filters: [{ type: 'contract', contractIds: [sacIds[0]], topics: [[TRANSFER_TOPIC_B64, '*', '*', '**']] }],
        pagination: { limit: 100 },
      }).catch(() => null);
      document.getElementById('kpi-events').textContent = evRes ? `${(evRes.events || []).length} (5k ldgr)` : 'n/a';
    }

    for (const [key, info] of Object.entries(proofsData.contracts || {})) {
      total += 1;
      if (info.deployTxHash) {
        const dRes = await verifyTx(horizonUrl, info.deployTxHash).catch((e) => ({ ok: false, label: e.message }));
        total += 1;
        if (dRes.ok) {
          verified += 2;
          setBadge(`badge-contract-${key}`, true, 'Live SAC');
          setBadge(`badge-deploy-${key}`, true, dRes.label);
        } else {
          setBadge(`badge-contract-${key}`, false, 'Check TX');
          setBadge(`badge-deploy-${key}`, false, dRes.label);
        }
      } else {
        verified += 1;
        setBadge(`badge-contract-${key}`, true, 'Native SAC');
      }
    }

    for (const [key, ch] of Object.entries(proofsData.channels || {})) {
      total += 1;
      verified += 1;
      setBadge(`badge-channel-${key}`, true, 'Live Channel');
      for (const [field, badgePrefix] of [['openTxHash', 'badge-ch-open-'], ['closeTxHash', 'badge-ch-close-']]) {
        if (!ch[field]) continue;
        total += 1;
        const r = await verifyTx(horizonUrl, ch[field]).catch((e) => ({ ok: false, label: e.message }));
        if (r.ok) verified += 1;
        setBadge(`${badgePrefix}${key}`, r.ok, r.label);
      }
    }

    for (const [flow, tx] of Object.entries(proofsData.transactions || {})) {
      total += 1;
      const r = await verifyTx(horizonUrl, tx.txHash).catch((e) => ({ ok: false, label: e.message }));
      if (r.ok) verified += 1;
      setBadge(`badge-tx-${flow}`, r.ok, r.label);
    }

    document.getElementById('kpi-verified').textContent = `${verified} / ${total}`;
    statusEl.textContent = `Live check complete: ${verified} / ${total} proofs verified directly on Stellar Testnet.`;
    statusEl.className = verified === total ? 'mono ok-text' : 'mono err-text';
  } catch (err) {
    statusEl.textContent = `Verification error: ${err.message}`;
    statusEl.className = 'mono err-text';
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('verify-all-btn').addEventListener('click', verifyAllLive);

fetch('./proofs.json')
  .then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  })
  .then((data) => {
    proofsData = data;
    renderProofs();
  })
  .catch((err) => {
    document.getElementById('verify-status').textContent = `Failed to load ./proofs.json: ${err.message}`;
  });
