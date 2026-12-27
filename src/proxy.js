// Drop-in zero-code Reverse Proxy for Tollrail.
// Monetizes ANY upstream HTTP API behind dual x402 v2 + MPP multi-asset pricing
// with SSRF host-allowlist protection and pre-settlement upstream validation.

import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_PROXY_CONFIG,
  PROXY_PORT,
  sendJson,
} from './config.js';

export function loadProxyConfig(configPath = DEFAULT_PROXY_CONFIG) {
  if (!existsSync(configPath)) {
    return { allowedUpstreamHosts: [], routes: [] };
  }
  const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  return {
    allowedUpstreamHosts: Array.isArray(parsed.allowedUpstreamHosts)
      ? parsed.allowedUpstreamHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
      : [],
    routes: Array.isArray(parsed.routes) ? parsed.routes : [],
  };
}

export function isUpstreamAllowed(targetUrl, allowedHosts = []) {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts || allowedHosts.length === 0) return false;
  return allowedHosts.includes(host);
}

export function matchProxyRoute(method, reqPath, routes = []) {
  const m = String(method || 'GET').toUpperCase();
  for (const route of routes) {
    const prefix = String(route.pathPrefix || '').replace(/\/+$/, '');
    if (!prefix) continue;
    if (reqPath === prefix || reqPath.startsWith(`${prefix}/`)) {
      const allowedMethods = Array.isArray(route.methods)
        ? route.methods.map((x) => String(x).toUpperCase())
        : ['GET'];
      if (allowedMethods.includes(m)) {
        return route;
      }
    }
  }
  return null;
}

export function buildUpstreamUrl(route, urlObj) {
  const base = String(route.upstreamUrl || '').replace(/\/+$/, '');
  const prefix = String(route.pathPrefix || '').replace(/\/+$/, '');
  const tail = route.stripPrefix !== false ? urlObj.pathname.slice(prefix.length) : urlObj.pathname;
  const normalizedTail = tail.startsWith('/') ? tail : `/${tail}`;
  return `${base}${normalizedTail === '/' && urlObj.pathname === prefix ? '' : normalizedTail}${urlObj.search}`;
}

export async function forwardToUpstream(route, urlObj, { allowedUpstreamHosts = [], fetchImpl = fetch, headers = {} } = {}) {
  const targetUrl = buildUpstreamUrl(route, urlObj);
  if (!isUpstreamAllowed(targetUrl, allowedUpstreamHosts)) {
    const err = new Error(`SSRF guard blocked upstream host: ${new URL(targetUrl).hostname}`);
    err.statusCode = 403;
    throw err;
  }

  const safeHeaders = { Accept: headers.accept || 'application/json' };
  const timeoutMs = Math.max(1000, Math.min(60_000, Number(route.timeoutMs) || 15_000));
  const res = await fetchImpl(targetUrl, {
    method: 'GET',
    headers: safeHeaders,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status >= 300 && res.status < 400) {
    const err = new Error(`Upstream redirect blocked by SSRF guard (HTTP ${res.status})`);
    err.statusCode = 502;
    err.upstreamStatus = res.status;
    throw err;
  }

  const bodyText = await res.text();
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`Upstream returned HTTP ${res.status}`);
    err.statusCode = 502;
    err.upstreamStatus = res.status;
    err.upstreamSnippet = bodyText.slice(0, 200);
    throw err;
  }

  return {
    targetUrl,
    status: res.status,
    contentType: res.headers.get('content-type') || 'application/json; charset=utf-8',
    bodyText,
  };
}

// Standalone proxy mode (proxies through Tollrail's dual-protocol API handler when started directly)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfgArgIdx = process.argv.indexOf('--config');
  const configPath = cfgArgIdx >= 0 ? process.argv[cfgArgIdx + 1] : DEFAULT_PROXY_CONFIG;
  const proxyConfig = loadProxyConfig(configPath);
  const { createApiApp } = await import('./server.js');
  const { server } = await createApiApp({ proxyConfig });
  server.listen(PROXY_PORT, '127.0.0.1', () => {
    console.log(`Tollrail Reverse Proxy listening on http://127.0.0.1:${PROXY_PORT} (${proxyConfig.routes.length} routes loaded from ${configPath})`);
  });
}
