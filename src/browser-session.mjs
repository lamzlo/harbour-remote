import { BROWSER_TOKEN } from './devices.mjs';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { Problem } from './errors.mjs';

// HTTPS is provided either by this listener or by the configured ingress in
// front of a loopback listener. Client-supplied forwarding headers are ignored.
export function browserContext(webServer, advertisedUrl) {
  if (!webServer || !advertisedUrl) return null;
  let url;
  try { url = new URL(advertisedUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) return null;
  const host = webServer.host;
  const loopback = host === '::1' || (typeof host === 'string' && isIP(host) === 4 && host.startsWith('127.'));
  if (webServer.protocol !== 'https:' && !loopback) return null;
  const id = createHash('sha256').update(url.origin).digest('hex').slice(0, 16);
  return { origin: url.origin, host: url.host, name: `__Secure-harbour-${id}` };
}

export function requireBrowserRequest(req, browser) {
  const { host, origin, 'sec-fetch-site': site, 'x-harbour-browser': marker } = req.headers;
  if (!browser || host !== browser.host || marker !== '1' || (site !== undefined && site !== 'same-origin') ||
      (origin !== undefined && origin !== browser.origin) || (req.method === 'POST' && origin !== browser.origin)) {
    throw new Problem(403, 'browser_origin', 'Open the device link at the configured HTTPS address.');
  }
}

export function isDesktopRequest(req, browser) {
  const { host, origin, 'sec-fetch-site': site, 'x-harbour-desktop': marker } = req.headers;
  return !!browser && host === browser.host && marker === '1' && origin === undefined && site === undefined;
}

export function browserToken(req, browser) {
  if (!browser || req.headers.host !== browser.host || req.headers['x-harbour-browser'] !== '1') return null;
  requireBrowserRequest(req, browser);
  const prefix = `${browser.name}=`;
  const fields = (req.headers.cookie || '').split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  if (fields.length !== 1) return null;
  const value = fields[0].slice(prefix.length);
  return BROWSER_TOKEN.test(value) ? value : null;
}

export function sessionCookie(browser, token, expiresAt) {
  const maxAge = token ? Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000)) : 0;
  return `${browser.name}=${token}; Path=/harbour/v1/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}
