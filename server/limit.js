'use strict';
// Small security helpers shared by server.js and v2.js.
//   createLimiter(max, queueTimeoutMs) — concurrency semaphore with a
//     bounded queue; excess work fails fast with a `busy` error
//     instead of piling up processes on Tower.
//   clientIp(req) — the real client IP behind Nginx Proxy Manager /
//     Cloudflare, from X-Forwarded-For's leftmost entry.
//   hostIsPrivate(hostname) / validatePublicUrl(url) — SSRF guard for
//     user-supplied URLs: rejects loopback, private LAN, link-local
//     and cloud-metadata hosts. DNS failures fail closed.
const dns = require('dns').promises;
const net = require('net');

function createLimiter(max, queueTimeoutMs) {
  let running = 0;
  const queue = [];
  function pump() {
    while (running < max && queue.length) {
      const job = queue.shift();
      clearTimeout(job.timer);
      running++;
      let done = false;
      const release = () => { if (done) return; done = true; running--; pump(); };
      job.run(release);
    }
  }
  function acquire() {
    return new Promise((resolve, reject) => {
      const job = { run: (release) => resolve(release), timer: null };
      job.timer = setTimeout(() => {
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        const e = new Error('busy');
        e.type = 'busy';
        reject(e);
      }, queueTimeoutMs);
      queue.push(job);
      pump();
    });
  }
  async function run(fn) {
    const release = await acquire();
    try { return await fn(); } finally { release(); }
  }
  return { acquire, run };
}

function clientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function ipIsPrivate(ip) {
  if (!net.isIP(ip)) return false;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const a = parts[0], b = parts[1];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
    return false;
  }
  const low = ip.toLowerCase();
  if (low === '::1') return true;
  // fe80::/10 link-local
  if (low.startsWith('fe8') || low.startsWith('fe9') ||
      low.startsWith('fea') || low.startsWith('feb')) return true;
  // fc00::/7 unique-local
  if (low.startsWith('fc') || low.startsWith('fd')) return true;
  // IPv4-mapped IPv6, e.g. ::ffff:192.168.1.1
  if (low.startsWith('::ffff:')) return ipIsPrivate(low.slice(7));
  return false;
}

async function hostIsPrivate(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (net.isIP(h)) return ipIsPrivate(h);
  if (h === 'localhost') return true;
  try {
    const addrs = await dns.lookup(h, { all: true });
    return addrs.some((a) => ipIsPrivate(a.address));
  } catch (e) {
    // Unresolvable: fail closed, so a DNS failure can't be used to
    // slip a private host past the check.
    return true;
  }
}

async function validatePublicUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch (e) { return { ok: false, error: 'bad-url' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'bad-url' };
  if (u.username || u.password) return { ok: false, error: 'bad-url' };
  if (await hostIsPrivate(u.hostname)) return { ok: false, error: 'private-host' };
  return { ok: true, url: u.toString() };
}

module.exports = { createLimiter, clientIp, ipIsPrivate, hostIsPrivate, validatePublicUrl };
