/*
 * Dokkadoki site API: newsletter signups + manga requests.
 *
 * POST /api/subscribe      {"email": "..."}  →  {"ok": true}
 * POST /api/request-manga  {"title": "..."}  →  {"ok": true, "title": "...", "count": N, "matched": bool}
 * GET  /api/requests?limit=10                →  {"ok": true, "requests": [{"title": "...", "count": N}]}
 * GET  /api/health                           →  {"ok": true, "db": true}
 *
 * Config via env vars: DB_HOST, DB_PORT, DB_USER, DB_PASS, DB_NAME, PORT.
 * Creates its own tables on startup, so MariaDB just needs the database
 * and a user with rights on it.
 *
 * Manga requests are de-duplicated fuzzily: titles are normalized (case,
 * punctuation, accents, noise words like "manga"/"vol 3"), then matched
 * against existing rows by edit distance and word-subset, so "one peice"
 * and "One Piece manga" count toward the same series.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const pathModule = require('path');
const mysql = require('mysql2/promise');
const { startNewsletterSync, resubscribeMembershipEmail, unsubscribeNewsletterEmail } = require('./newsletter-sync');
const { createEbayClient } = require('./ebay');
const { verifyUnsubscribeToken } = require('./newsletter-renderer');
const { ensureNewsletterTables } = require('./newsletter-service');
const { loadEnvFile } = require('./env-loader');
const { approvedMonthlyHistory, approveMonthlyResult, approvedMonthlyResult, ensureMangaRankingTables, pendingMonthlyResult, startMangaRankingReview } = require('./manga-ranking');

loadEnvFile(pathModule.join(__dirname, '.env'));

// Public source fingerprint, never configuration or secret material.
const RELEASE_FILES = ['server.js', 'ebay.js', 'env-loader.js', 'manga-ranking.js', 'newsletter-content.js', 'newsletter-renderer.js', 'newsletter-runner.js', 'newsletter-service.js', 'newsletter-sync.js', 'package.json'];
const BUILD = crypto.createHash('sha256');
for (const file of RELEASE_FILES) BUILD.update(fs.readFileSync(pathModule.join(__dirname, file)));
const BUILD_ID = BUILD.digest('hex');

const PORT = parseInt(process.env.PORT || '3001', 10);
const TRUST_PROXY = process.env.TRUST_PROXY === 'cloudflare';
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || '')
  .split(',').map((v) => v.trim()).filter(Boolean));
const ebayCategories = (process.env.EBAY_CATEGORY_IDS || '').split(',').map((v) => v.trim()).filter(Boolean);
const ebayClient = createEbayClient({
  clientId: process.env.EBAY_CLIENT_ID || '',
  clientSecret: process.env.EBAY_CLIENT_SECRET || '',
  seller: process.env.EBAY_SELLER || 'dokkadokiltd',
  categoryIds: ebayCategories.length ? ebayCategories : undefined,
  userToken: process.env.EBAY_USER_TOKEN || '',
});

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306', 10),
  user: process.env.DB_USER || 'dokkadoki',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'dokkadoki',
  connectionLimit: 4,
});

async function ensureTables() {
  await pool.query(`CREATE TABLE IF NOT EXISTS launch_list (
    id INT AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(254) NOT NULL UNIQUE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) CHARACTER SET utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS manga_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(160) NOT NULL,
    title_normalized VARCHAR(160) NOT NULL,
    month CHAR(7) NOT NULL,
    request_count INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_title_month (title_normalized, month)
  ) CHARACTER SET utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS manga_request_votes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    request_id INT NOT NULL,
    voter CHAR(64) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_vote (request_id, voter)
  ) CHARACTER SET utf8mb4`);
  await ensureMangaRankingTables(pool);
  await ensureNewsletterTables(pool);
  // migrate a pre-month table shape if one exists
  try {
    await pool.query('SELECT month FROM manga_requests LIMIT 1');
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR') {
      await pool.query("ALTER TABLE manga_requests ADD COLUMN month CHAR(7) NOT NULL DEFAULT ''");
      await pool.query("UPDATE manga_requests SET month = DATE_FORMAT(created_at, '%Y-%m') WHERE month = ''");
      await pool.query('ALTER TABLE manga_requests DROP INDEX title_normalized');
      await pool.query('ALTER TABLE manga_requests ADD UNIQUE KEY uniq_title_month (title_normalized, month)');
      console.log('migrated manga_requests to monthly shape');
    } else { throw e; }
  }
}

function monthKey(offset) {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() + (offset || 0));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}


/* one vote per person per series per month: voters are stored only as a
   salted one-way hash of address + a random per-browser id - never the
   address itself. The device id means people sharing wifi (e.g. in the
   café) each get their own vote. */
let VOTE_SALT = process.env.VOTE_SALT || '';
function initializeVoteSalt() {
  if (VOTE_SALT.length >= 32) return;
  const saltFile = process.env.VOTE_SALT_FILE || pathModule.join(__dirname, '.vote-salt');
  try {
    VOTE_SALT = fs.readFileSync(saltFile, 'utf8').trim();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(saltFile, generated + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      VOTE_SALT = generated;
      console.log(`Created persistent voting secret at ${saltFile}`);
    } catch (writeError) {
      if (writeError.code !== 'EEXIST') throw writeError;
      VOTE_SALT = fs.readFileSync(saltFile, 'utf8').trim();
    }
  }
  if (VOTE_SALT.length < 32) throw new Error('Voting secret must be at least 32 characters');
}
function voterHash(ip, device) {
  if (VOTE_SALT.length < 32) throw new Error('VOTE_SALT must be at least 32 characters');
  return crypto.createHash('sha256').update(ip + '|' + (device || '') + '|' + VOTE_SALT).digest('hex');
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/* ---- fuzzy title matching ---- */

const NOISE_WORDS = new Set(['the', 'a', 'an', 'manga', 'series']);

/* requests containing these (as whole words, after normalization) are
   rejected before storage. Extend as needed; legit titles that trip it
   can always be added by hand in Adminer. */
const BLOCKED_WORDS = new Set([
  'fuck', 'fucking', 'fucker', 'fuckers', 'fucked', 'motherfucker',
  'shit', 'shite', 'bullshit', 'cunt', 'cunts', 'bitch', 'bitches',
  'cock', 'cocks', 'dick', 'dicks', 'knob', 'prick', 'twat', 'twats',
  'wank', 'wanker', 'wankers', 'wanking', 'bollocks', 'piss', 'pissed',
  'arse', 'arsehole', 'ass', 'asshole', 'assholes', 'pussy', 'tits',
  'cum', 'jizz', 'slut', 'sluts', 'whore', 'whores',
  'nigger', 'niggers', 'nigga', 'niggas', 'faggot', 'faggots',
  'retard', 'retarded', 'spastic', 'paki', 'chink', 'kike', 'tranny',
  'rape', 'rapist', 'porn', 'porno',
]);
const BLOCKED_SKELETONS = new Set([...BLOCKED_WORDS].map((w) => w.replace(/[aeiou]/g, '')));
function containsBlocked(rawTitle, norm) {
  if (norm.split(' ').some((t) => BLOCKED_WORDS.has(t))) return true;
  // masked variants ("f*ck", "sh1t"): only tokens containing symbols/digits
  // get the aggressive de-masked + vowel-stripped comparison, so clean words
  // like "shot" or "assassination" can never false-positive
  return rawTitle.toLowerCase().split(/\s+/).some((tok) => {
    if (!/[^a-z]/.test(tok)) return false;
    const mapped = tok
      .replace(/@/g, 'a').replace(/[$5]/g, 's').replace(/0/g, 'o')
      .replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/7/g, 't')
      .replace(/[^a-z]/g, '');
    if (!mapped) return false;
    return BLOCKED_WORDS.has(mapped) || BLOCKED_SKELETONS.has(mapped.replace(/[aeiou]/g, ''));
  });
}

function normalizeTitle(raw) {
  let s = raw.toLowerCase().normalize('NFKD').replace(/[\̀-\ͯ]/g, '');
  s = s.normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  let tokens = s.split(/\s+/).filter(Boolean);
  // drop "vol 3" / "volume 12" style suffixes
  tokens = tokens.filter((t, i, arr) => {
    if (t === 'vol' || t === 'volume') return false;
    if (/^\d+$/.test(t) && (arr[i - 1] === 'vol' || arr[i - 1] === 'volume')) return false;
    return true;
  });
  const kept = tokens.filter((t) => !NOISE_WORDS.has(t));
  return (kept.length ? kept : tokens).join(' ').slice(0, 160);
}

function levenshtein(a, b) {
  // optimal string alignment: like Levenshtein but adjacent-letter swaps cost 1
  if (a === b) return 0;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
      }
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

function sameSeries(a, b) {
  // Explicit aliases only: a missing suffix often denotes a distinct sequel.
  const aliases = { 'hero academia': 'my hero academia' };
  a = Object.hasOwn(aliases, a) ? aliases[a] : a;
  b = Object.hasOwn(aliases, b) ? aliases[b] : b;
  if (a === b) return true;
  if (a.split(' ').length !== b.split(' ').length) return false;
  const tolerance = Math.max(1, Math.floor(Math.min(a.length, b.length) / 4));
  return Math.abs(a.length - b.length) <= tolerance && levenshtein(a, b) <= tolerance;
}

/* naive per-IP, per-endpoint rate limit */
const attempts = new Map();
function rateLimited(ip, bucket, max) {
  const key = bucket + ':' + ip;
  const now = Date.now();
  const windowStart = now - 60 * 60 * 1000;
  const list = (attempts.get(key) || []).filter((t) => t > windowStart);
  if (list.length >= max) return true;
  list.push(now);
  attempts.set(key, list);
  if (attempts.size > 10000) attempts.clear(); // crude memory cap
  return false;
}

function buildJsonHeaders({ corsOrigin = '', edgeCacheSeconds = 0, publicCors = false } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': edgeCacheSeconds > 0
      ? 'no-cache, max-age=0, must-revalidate'
      : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (edgeCacheSeconds > 0) {
    headers['Cloudflare-CDN-Cache-Control'] = `public, max-age=${edgeCacheSeconds}`;
  }
  if (publicCors) {
    headers['Access-Control-Allow-Origin'] = '*';
  } else if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
    headers.Vary = 'Origin';
  }
  return headers;
}

function send(res, code, body, options = {}) {
  const headers = buildJsonHeaders({ corsOrigin: res.corsOrigin, ...options });
  res.writeHead(code, headers);
  res.end(JSON.stringify(body));
}

function sendHtml(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
  });
  res.end(body);
}

function isJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringField(body, key) {
  if (!(key in body)) return '';
  return typeof body[key] === 'string' ? body[key] : null;
}

function failRequest(res, error) {
  console.error('Request failed:', error.code || 'INTERNAL_ERROR');
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  const badUrl = error.code === 'ERR_INVALID_URL';
  send(res, badUrl ? 400 : 500, { ok: false, error: badUrl ? 'Bad request.' : 'Something went wrong - please try again.' });
}

function readBody(req, res, callback) {
  // EventEmitter does not await async listeners. Always observe their promises.
  const cb = (error, body) => { Promise.resolve().then(() => callback(error, body)).catch((failure) => failRequest(res, failure)); };
  let raw = '';
  let finished = false;
  req.on('data', (c) => {
    if (finished) return;
    raw += c;
    if (raw.length > 4096) {
      finished = true;
      raw = '';
      cb(new Error('body too large'));
    }
  });
  req.on('end', () => {
    if (finished) return;
    finished = true;
    try {
      const body = JSON.parse(raw || '{}');
      if (!isJsonObject(body)) return cb(new Error('bad json'));
      cb(null, body);
    } catch {
      cb(new Error('bad json'));
    }
  });
}

function clientIp(req) {
  const forwarded = TRUST_PROXY ? req.headers['cf-connecting-ip'] : '';
  return (forwarded || req.socket.remoteAddress || '')
    .toString().split(',')[0].trim();
}

function requestOriginAllowed(req, res, path = '') {
  // Token-bearing confirmation pages use no-referrer, which can produce an
  // opaque Origin on form POSTs (including in embedded email/Discord browsers).
  // These exact routes validate their recipient/one-time approval token before
  // any state change. Keep the exception scoped to POST and these paths only.
  if (req.method === 'POST' && (path === '/api/newsletter/unsubscribe' || path === '/api/manga-results/review')) return true;
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin/non-browser requests do not need CORS
  let allowed = ALLOWED_ORIGINS.has(origin);
  try {
    const originHost = new URL(origin).host;
    // Forwarded headers are caller-controlled on the LAN ingress; never use
    // them to authorize an Origin.
    const requestHost = String(req.headers.host || '');
    if (originHost === requestHost) allowed = true;
  } catch (_) { /* handled by the public-origin checks below */ }
  // With no explicit production allow-list, permit only localhost and RFC1918
  // origins for private-LAN testing. Public origins remain denied by default.
  if (!allowed && ALLOWED_ORIGINS.size === 0) {
    try {
      const host = new URL(origin).hostname;
      allowed = host === 'localhost' || host === '127.0.0.1' || host === '::1' ||
        /^10\./.test(host) || /^192\.168\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /\.local$/i.test(host);
    } catch (_) { allowed = false; }
  }
  if (!allowed) return false;
  res.corsOrigin = origin;
  return true;
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (!requestOriginAllowed(req, res, path)) {
    return send(res, 403, { ok: false, error: 'Origin not allowed.' });
  }

  if (req.method === 'OPTIONS') { // CORS preflight (LAN testing hits the API cross-port)
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'X-Content-Type-Options': 'nosniff',
    };
    if (res.corsOrigin) {
      headers['Access-Control-Allow-Origin'] = res.corsOrigin;
      headers.Vary = 'Origin';
    }
    res.writeHead(204, headers);
    return res.end();
  }

  if (req.method === 'GET' && (path === '/api/health' || path === '/health')) {
    try {
      await pool.query('SELECT 1');
      return send(res, 200, { ok: true, db: true, build: BUILD_ID });
    } catch (e) {
      return send(res, 500, { ok: false, db: false });
    }
  }

  if (req.method === 'GET' && path === '/api/newsletter/unsubscribe') {
    const token = url.searchParams.get('token') || '';
    const email = verifyUnsubscribeToken(token, process.env.NEWSLETTER_TOKEN_SECRET || '');
    if (!email) return sendHtml(res, 400, '<!doctype html><title>Invalid link</title><main><h1>This unsubscribe link is invalid or incomplete.</h1></main>');
    const action = `/api/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;
    return sendHtml(res, 200, `<!doctype html><title>Unsubscribe from Dokkadoki</title><main style="max-width:36rem;margin:4rem auto;padding:1rem;font-family:sans-serif;text-align:center"><h1>Leave the Dokkadoki newsletter?</h1><p>You will stop receiving future editions.</p><form method="post" action="${action}"><button type="submit" style="padding:.8rem 1.2rem">Confirm unsubscribe</button></form></main>`);
  }

  if (req.method === 'POST' && path === '/api/newsletter/unsubscribe') {
    const token = url.searchParams.get('token') || '';
    const email = verifyUnsubscribeToken(token, process.env.NEWSLETTER_TOKEN_SECRET || '');
    if (!email) return sendHtml(res, 400, '<!doctype html><title>Invalid link</title><main><h1>This unsubscribe link is invalid or incomplete.</h1></main>');
    try {
      await unsubscribeNewsletterEmail({
        config: { supabaseUrl: process.env.SUPABASE_URL, supabaseSecretKey: process.env.SUPABASE_SECRET_KEY },
        email,
        pool,
      });
      return sendHtml(res, 200, '<!doctype html><title>Unsubscribed</title><main style="max-width:36rem;margin:4rem auto;padding:1rem;font-family:sans-serif;text-align:center"><h1>You have been unsubscribed.</h1><p>You will not receive future Dokkadoki newsletters.</p></main>');
    } catch (error) {
      console.error('Newsletter unsubscribe error:', error.message);
      return sendHtml(res, 500, '<!doctype html><title>Try again</title><main><h1>We could not unsubscribe you just now. Please try again shortly.</h1></main>');
    }
  }

  if (req.method === 'GET' && path === '/api/manga-results/review') {
    const token = url.searchParams.get('token') || '';
    const result = await pendingMonthlyResult({ pool, token });
    if (!result) return sendHtml(res, 404, '<!doctype html><title>Unavailable</title><main><h1>This approval link is invalid, expired, or already used.</h1></main>');
    const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
    const list = result.rankings.length ? `<ol>${result.rankings.map((item) => `<li><strong>${escape(item.title)}</strong>: ${item.count} vote${item.count === 1 ? '' : 's'}</li>`).join('')}</ol>` : '<p>No eligible requests were submitted.</p>';
    const action = `/api/manga-results/review?token=${encodeURIComponent(token)}`;
    return sendHtml(res, 200, `<!doctype html><title>Review manga rankings</title><main style="max-width:36rem;margin:4rem auto;padding:1rem;font-family:sans-serif"><h1>Review ${escape(result.month)} manga rankings</h1>${list}<p>Approving publishes this exact snapshot on the Dokkadoki request page.</p><form method="post" action="${action}"><button type="submit" formaction="${action}&decision=approved">Approve and publish</button> <button type="submit" formaction="${action}&decision=rejected">Reject</button></form></main>`);
  }

  if (req.method === 'POST' && path === '/api/manga-results/review') {
    const outcome = await approveMonthlyResult({ pool, token: url.searchParams.get('token') || '', decision: url.searchParams.get('decision') || '' });
    if (!outcome.updated) return sendHtml(res, 400, '<!doctype html><title>Unavailable</title><main><h1>This approval link is invalid, expired, or already used.</h1></main>');
    return sendHtml(res, 200, `<!doctype html><title>Saved</title><main style="max-width:36rem;margin:4rem auto;padding:1rem;font-family:sans-serif;text-align:center"><h1>${outcome.status === 'approved' ? 'Rankings approved and published.' : 'Rankings rejected.'}</h1></main>`);
  }

  if (req.method === 'GET' && path === '/api/requests') {
    try {
      if (url.searchParams.has('history')) {
        if (url.searchParams.getAll('history').length !== 1 || url.searchParams.get('history') !== '6') {
          return send(res, 400, { ok: false, error: 'Choose the previous six months.' });
        }
        const months = await approvedMonthlyHistory({ pool });
        return send(res, 200, { ok: true, months });
      }
      const month = monthKey(-1);
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '3', 10) || 3, 1), 10);
      const rows = (await approvedMonthlyResult({ pool, month })).slice(0, limit);
      return send(res, 200, { ok: true, month, requests: rows });
    } catch (e) {
      console.error('DB error:', e.message);
      return send(res, 500, { ok: false, error: 'Something went wrong - please try again.' });
    }
  }

  if (req.method === 'GET' && path === '/api/ebay-items') {
    try {
      return send(res, 200, { ok: true, items: await ebayClient.latestItems() }, {
        edgeCacheSeconds: 15 * 60,
        publicCors: true,
      });
    } catch (e) {
      console.error('eBay error:', e.message);
      const staleItems = ebayClient.staleItems();
      if (staleItems) {
        return send(res, 200, { ok: true, stale: true, items: staleItems });
      }
      return send(res, 503, { ok: false, error: 'Shop items are temporarily unavailable.' });
    }
  }

  if (req.method === 'POST' && path === '/api/request-manga') {
    if (rateLimited(clientIp(req), 'req', 10)) {
      return send(res, 429, { ok: false, error: 'Too many requests - try again later.' });
    }
    return readBody(req, res, async (err, body) => {
      if (err) return send(res, 400, { ok: false, error: 'Bad request.' });
      const website = stringField(body, 'website');
      const rawTitle = stringField(body, 'title');
      const deviceValue = stringField(body, 'device');
      if (website === null || rawTitle === null || deviceValue === null) {
        return send(res, 400, { ok: false, error: 'Bad request.' });
      }
      if (website) return send(res, 200, { ok: true, title: '', count: 1, matched: false }); // honeypot

      const title = rawTitle.trim().replace(/\s+/g, ' ').slice(0, 160);
      const norm = normalizeTitle(title);
      if (title.length < 2 || !norm) {
        return send(res, 400, { ok: false, error: 'Give us a series name to look for!' });
      }
      if (containsBlocked(title, norm)) {
        return send(res, 400, { ok: false, error: 'Let’s keep it to series we could put on the shelf! 🌸' });
      }
      try {
        const month = monthKey(0); // requests only compete within the current month
        const device = deviceValue.slice(0, 64);
        const voter = voterHash(clientIp(req), device);

        // one vote per person per series per month: only bump the count if
        // this voter hasn't already voted for this row
        async function castVote(row) {
          try {
            await pool.query('INSERT INTO manga_request_votes (request_id, voter) VALUES (?, ?)', [row.id, voter]);
          } catch (e) {
            if (e.code === 'ER_DUP_ENTRY') {
              return send(res, 200, { ok: true, title: row.title, count: row.request_count, matched: true, alreadyCounted: true });
            }
            throw e;
          }
          await pool.query('UPDATE manga_requests SET request_count = request_count + 1 WHERE id = ?', [row.id]);
          return send(res, 200, { ok: true, title: row.title, count: row.request_count + 1, matched: true });
        }

        const [rows] = await pool.query(
          'SELECT id, title, title_normalized, request_count FROM manga_requests WHERE month = ?', [month]);
        const match = rows.find((r) => sameSeries(norm, r.title_normalized));
        if (match) return await castVote(match);

        try {
          const [ins] = await pool.query('INSERT INTO manga_requests (title, title_normalized, month) VALUES (?, ?, ?)', [title, norm, month]);
          await pool.query('INSERT IGNORE INTO manga_request_votes (request_id, voter) VALUES (?, ?)', [ins.insertId, voter]);
        } catch (e) {
          if (e.code === 'ER_DUP_ENTRY') { // lost a race creating the row; vote on the winner's row
            const [[row]] = await pool.query('SELECT id, title, request_count FROM manga_requests WHERE title_normalized = ? AND month = ?', [norm, month]);
            return await castVote(row);
          }
          throw e;
        }
        return send(res, 200, { ok: true, title, count: 1, matched: false });
      } catch (e) {
        console.error('DB error:', e.message);
        return send(res, 500, { ok: false, error: 'Something went wrong - please try again.' });
      }
    });
  }

  if (req.method === 'POST' && (path === '/api/subscribe' || path === '/subscribe')) {
    if (rateLimited(clientIp(req), 'sub', 5)) {
      return send(res, 429, { ok: false, error: 'Too many attempts - try again later.' });
    }
    return readBody(req, res, async (err, body) => {
      if (err) return send(res, 400, { ok: false, error: 'Bad request.' });
      const website = stringField(body, 'website');
      const emailValue = stringField(body, 'email');
      if (website === null || emailValue === null) {
        return send(res, 400, { ok: false, error: 'Bad request.' });
      }
      if (website) return send(res, 200, { ok: true }); // honeypot

      const email = emailValue.trim().toLowerCase();
      if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
        return send(res, 400, { ok: false, error: 'That doesn’t look like an email address.' });
      }
      try {
        await resubscribeMembershipEmail({
          config: {
            supabaseUrl: process.env.SUPABASE_URL,
            supabaseSecretKey: process.env.SUPABASE_SECRET_KEY,
          },
          email,
        });
        await pool.query('INSERT IGNORE INTO launch_list (email) VALUES (?)', [email]);
        return send(res, 200, { ok: true });
      } catch (e) {
        console.error('Newsletter subscribe error:', e.message);
        return send(res, 500, { ok: false, error: 'Something went wrong - please try again.' });
      }
    });
  }

  send(res, 404, { ok: false, error: 'Not found.' });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => failRequest(res, error));
});

if (require.main === module) {
  console.log('API release ready:', BUILD_ID);
  // Backup archives contain the explicit deployed source allowlist, not .env/data.
  try {
    const directory = pathModule.join(__dirname, 'backups');
    const latest = fs.readdirSync(directory).filter((name) => /^pre-\d{8}-\d{6}\.tar\.gz$/.test(name)).sort().pop();
    if (latest) {
      const archive = fs.readFileSync(pathModule.join(directory, latest));
      const tar = require('zlib').gunzipSync(archive);
      const names = new Set();
      for (let offset = 0; offset + 512 <= tar.length; ) {
        const name = tar.subarray(offset, offset + 100).toString().replace(/\0.*$/s, '');
        if (!name) break;
        const size = parseInt(tar.subarray(offset + 124, offset + 136).toString().replace(/\0.*$/s, '').trim(), 8);
        if (!Number.isFinite(size)) throw new Error('Invalid backup archive');
        names.add(name.replace(/^\.\//, ''));
        offset += 512 + Math.ceil(size / 512) * 512;
      }
      if (!RELEASE_FILES.every((name) => names.has(name))) throw new Error('Incomplete backup archive');
      console.log('Deployment backup ready:', latest, 'sha256=' + crypto.createHash('sha256').update(archive).digest('hex'));
    }
  } catch (_) { console.error('Deployment backup verification failed; inspect before further changes.'); }
  try {
    initializeVoteSalt();
  } catch (e) {
    console.error(`Refusing to start: ${e.message}`);
    process.exit(1);
  }
  ensureTables()
    .then(async () => {
      console.log('tables ready');
      await startNewsletterSync({
        config: {
          supabaseUrl: process.env.SUPABASE_URL,
          supabaseSecretKey: process.env.SUPABASE_SECRET_KEY,
        },
        pool,
        intervalMs: process.env.NEWSLETTER_SYNC_INTERVAL_MS,
        log: console,
      });
      await startMangaRankingReview({
        pool,
        config: { webhookUrl: process.env.DISCORD_MANGA_WEBHOOK_URL, publicApiUrl: process.env.PUBLIC_API_URL },
        intervalMs: process.env.MANGA_RANKING_INTERVAL_MS,
        log: console,
      });
    })
    .catch((e) => console.error('Could not ensure tables (will retry on first use):', e.message));

  server.listen(PORT, () => console.log(`Dokkadoki API listening on :${PORT}`));
}

server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;

module.exports = {
  buildJsonHeaders,
  requestOriginAllowed,
  normalizeTitle,
  levenshtein,
  sameSeries,
  containsBlocked,
  isJsonObject,
  stringField,
};
