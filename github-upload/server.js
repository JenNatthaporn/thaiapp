// Web server and account API for Thai for Work. Uses PostgreSQL when DATABASE_URL is set.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');
const remind = require('./reminders');

const scrypt = promisify(crypto.scrypt);
const SESSION_DAYS = 30;
const MAX_BODY = 600 * 1024;
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS accounts (
     id text PRIMARY KEY,
     name text NOT NULL,
     name_lower text NOT NULL,
     pass text NOT NULL,
     recovery text NOT NULL,
     data text NOT NULL,
     version integer NOT NULL,
     created_at timestamptz NOT NULL,
     updated_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS accounts_name ON accounts (name_lower)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     expires timestamptz NOT NULL
   )`
];

const random = n => [...crypto.randomBytes(n)].map(b => ABC[b % 32]).join('');
const group = s => s.match(/.{4}/g).join('-');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

async function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + (await scrypt(secret, salt, 64)).toString('hex');
}
async function checkSecret(secret, stored) {
  const [salt, hex] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(hex, 'hex'), await scrypt(secret, salt, 64));
}

class Fail extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// slows down password guessing; counts are per server process
function limiter(max, minutes) {
  const hits = new Map();
  return key => {
    const now = Date.now();
    if (hits.size > 10000) hits.clear();
    let h = hits.get(key);
    if (!h || h.until < now) hits.set(key, h = { n: 0, until: now + minutes * 60000 });
    if (++h.n > max) throw new Fail(429, 'Too many tries. Wait a few minutes and try again.');
  };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return reject(new Fail(415, 'Send JSON.'));
    const parts = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Fail(413, 'Too much data.')); req.resume(); return; }
      parts.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (!body || typeof body !== 'object') throw 0;
        resolve(body);
      } catch (e) { reject(new Fail(400, 'Bad request.')); }
    });
    req.on('error', reject);
  });
}

const text = v => (typeof v === 'string' ? v : '');
function checkPassword(p) {
  if (p.length < 6 || p.length > 200) throw new Fail(400, 'Password needs at least 6 characters.');
}

// Thai AI voice (Azure Speech). Off until both variables are set; the key never leaves the server.
const TTS_VOICES = { f: 'th-TH-PremwadeeNeural', m: 'th-TH-NiwatNeural' };
function speech() {
  const key = process.env.AZURE_SPEECH_KEY;
  const region = (process.env.AZURE_SPEECH_REGION || '').trim().toLowerCase();
  const on = !!key && /^[a-z0-9]+$/.test(region);
  const cache = new Map();
  const perIp = limiter(200, 10);
  const everyone = limiter(3000, 60 * 24);

  async function audio(voice, words, ip) {
    const id = voice + words;
    if (cache.has(id)) return cache.get(id);
    perIp(ip);
    everyone('all');
    const safe = words.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
    const r = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key.trim(),
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
        'User-Agent': 'app'
      },
      body: `<speak version="1.0" xml:lang="th-TH"><voice name="${TTS_VOICES[voice]}">${safe}</voice></speak>`,
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) throw new Error('Speech service answered ' + r.status);
    const mp3 = Buffer.from(await r.arrayBuffer());
    if (cache.size >= 1500) cache.delete(cache.keys().next().value);
    cache.set(id, mp3);
    return mp3;
  }

  async function serve(req, res) {
    const q = new URL(req.url, 'http://x').searchParams;
    const words = (q.get('t') || '').trim();
    if (!on || words.length > 300 || !/[ก-๛]/.test(words)) {
      res.writeHead(on ? 400 : 404);
      return res.end();
    }
    try {
      const mp3 = await audio(q.get('v') === 'f' ? 'f' : 'm', words, String(req.headers['x-real-ip'] || req.socket.remoteAddress));
      const head = { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=604800', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' };
      // iPhones ask for audio in pieces
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (range && +range[1] < mp3.length) {
        const from = +range[1];
        const to = Math.min(range[2] ? +range[2] : mp3.length - 1, mp3.length - 1);
        res.writeHead(206, { ...head, 'Content-Range': `bytes ${from}-${to}/${mp3.length}`, 'Content-Length': to - from + 1 });
        return res.end(mp3.subarray(from, to + 1));
      }
      res.writeHead(200, { ...head, 'Content-Length': mp3.length });
      res.end(mp3);
    } catch (e) {
      if (!(e instanceof Fail)) console.error(e.message);
      res.writeHead(e.status || 502);
      res.end();
    }
  }
  return { on, serve };
}

function createApp(pool, push) {
  const tts = speech();
  const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
  const packed = zlib.gzipSync(page);
  const perIp = limiter(60, 10);
  const perAccount = limiter(10, 10);
  const signups = limiter(30, 60);

  const query = (sql, args) => pool.query(sql, args).then(r => r.rows);

  async function newSession(accountId) {
    const token = crypto.randomBytes(32).toString('hex');
    await query('DELETE FROM sessions WHERE expires < $1', [new Date()]);
    await query('INSERT INTO sessions (token, account_id, expires) VALUES ($1, $2, $3)',
      [sha(token), accountId, new Date(Date.now() + SESSION_DAYS * 864e5)]);
    return token;
  }

  async function signedIn(req) {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!token) throw new Fail(401, 'Please log in.');
    const [s] = await query('SELECT account_id FROM sessions WHERE token = $1 AND expires > $2', [sha(token), new Date()]);
    if (!s) throw new Fail(401, 'Please log in.');
    const [account] = await query('SELECT * FROM accounts WHERE id = $1', [s.account_id]);
    if (!account) throw new Fail(401, 'Please log in.');
    return { account, token };
  }

  const publicAccount = a => ({ id: a.id, name: a.name, version: a.version, data: JSON.parse(a.data) });

  const pushLimit = limiter(30, 10);
  const endpointOf = body => {
    const endpoint = text(body.endpoint);
    if (!remind.allowed(endpoint)) throw new Fail(400, 'This browser cannot receive reminders.');
    return endpoint;
  };

  const routes = {
    'GET /api/push-key': async () => ({ key: (await push.ready()).publicKey }),

    'POST /api/push': async (req, ip) => {
      pushLimit(ip);
      const { account } = await signedIn(req);
      const body = await readJson(req);
      const endpoint = endpointOf(body);
      const minute = Number(body.minute), zone = Number(body.zone);
      if (!Number.isInteger(minute) || minute < 0 || minute > 1439 || !Number.isInteger(zone) || Math.abs(zone) > 840) throw new Fail(400, 'Bad request.');
      await query('DELETE FROM push_subs WHERE endpoint = $1', [endpoint]);
      const mine = await query('SELECT endpoint FROM push_subs WHERE account_id = $1', [account.id]);
      if (mine.length >= 5) await query('DELETE FROM push_subs WHERE account_id = $1', [account.id]);
      await query('INSERT INTO push_subs (endpoint, account_id, minute, zone, last_sent) VALUES ($1,$2,$3,$4,$5)', [endpoint, account.id, minute, zone, '']);
      return { ok: true };
    },

    'POST /api/push-off': async req => {
      const { account } = await signedIn(req);
      const endpoint = endpointOf(await readJson(req));
      await query('DELETE FROM push_subs WHERE endpoint = $1 AND account_id = $2', [endpoint, account.id]);
      return { ok: true };
    },

    'POST /api/push-test': async (req, ip) => {
      pushLimit(ip);
      const { account } = await signedIn(req);
      const endpoint = endpointOf(await readJson(req));
      const [mine] = await query('SELECT endpoint FROM push_subs WHERE endpoint = $1 AND account_id = $2', [endpoint, account.id]);
      if (!mine) throw new Fail(404, 'Turn the reminder on first.');
      if (!(await push.send(endpoint))) throw new Fail(502, 'The notification service did not accept it.');
      return { ok: true };
    },

    'GET /api/health': async () => {
      await query('SELECT 1 AS ok');
      return { db: true, tts: tts.on };
    },

    'POST /api/signup': async (req, ip) => {
      signups(ip);
      const body = await readJson(req);
      const name = text(body.name).trim();
      const password = text(body.password);
      if (!/^[\p{L}\p{M}\p{N}_.-]{3,20}$/u.test(name)) throw new Fail(400, 'Username: 3 to 20 letters or numbers, no spaces.');
      if (/^TW-[A-Z2-9]{4}-[A-Z2-9]{4}$/i.test(name)) throw new Fail(400, 'A username cannot look like an Account ID.');
      checkPassword(password);
      const id = 'TW-' + group(random(8));
      const recovery = group(random(12));
      const now = new Date();
      await query(
        'INSERT INTO accounts (id, name, name_lower, pass, recovery, data, version, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [id, name, name.toLowerCase(), await hashSecret(password), await hashSecret(recovery), '{}', 0, now, now]);
      return { id, name, recovery, token: await newSession(id), version: 0, data: {} };
    },

    'POST /api/login': async (req, ip) => {
      perIp(ip);
      const body = await readJson(req);
      const login = text(body.login).trim();
      const password = text(body.password).slice(0, 200);
      perAccount(ip + ' ' + login.toLowerCase());
      const found = /^TW-[A-Z2-9]{4}-[A-Z2-9]{4}$/i.test(login)
        ? await query('SELECT * FROM accounts WHERE id = $1', [login.toUpperCase()])
        : await query('SELECT * FROM accounts WHERE name_lower = $1 LIMIT 20', [login.toLowerCase()]);
      const ok = [];
      for (const a of found) if (await checkSecret(password, a.pass)) ok.push(a);
      if (!ok.length) throw new Fail(401, 'Username, ID or password is not correct.');
      if (ok.length > 1) throw new Fail(409, 'Several accounts match. Log in with your Account ID.');
      return { ...publicAccount(ok[0]), token: await newSession(ok[0].id) };
    },

    'POST /api/recover': async (req, ip) => {
      perIp(ip);
      const body = await readJson(req);
      const id = text(body.id).trim().toUpperCase();
      const code = text(body.recovery).trim().toUpperCase();
      const password = text(body.password);
      perAccount(ip + ' recover ' + id);
      checkPassword(password);
      const [a] = await query('SELECT * FROM accounts WHERE id = $1', [id]);
      if (!a || !(await checkSecret(code, a.recovery))) throw new Fail(401, 'Account ID or recovery code is not correct.');
      await query('UPDATE accounts SET pass = $1, updated_at = $2 WHERE id = $3', [await hashSecret(password), new Date(), id]);
      await query('DELETE FROM sessions WHERE account_id = $1', [id]);
      return { ...publicAccount(a), token: await newSession(id) };
    },

    'GET /api/me': async req => publicAccount((await signedIn(req)).account),

    'PUT /api/data': async req => {
      const { account } = await signedIn(req);
      const body = await readJson(req);
      if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) throw new Fail(400, 'Bad request.');
      // the version check stops one phone silently overwriting another
      const rows = await query(
        'UPDATE accounts SET data = $1, version = version + 1, updated_at = $2 WHERE id = $3 AND version = $4 RETURNING version',
        [JSON.stringify(body.data), new Date(), account.id, Number(body.version) || 0]);
      if (rows.length) return { version: rows[0].version };
      const [fresh] = await query('SELECT * FROM accounts WHERE id = $1', [account.id]);
      return { status: 409, body: publicAccount(fresh) };
    },

    'POST /api/logout': async req => {
      const { token } = await signedIn(req);
      await query('DELETE FROM sessions WHERE token = $1', [sha(token)]);
      return { ok: true };
    }
  };

  function send(res, status, body) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify(body));
  }

  return async (req, res) => {
    const url = req.url.split('?')[0];

    if (url === '/api/tts' && req.method === 'GET') return tts.serve(req, res);

    if (url.startsWith('/api/')) {
      const route = routes[req.method + ' ' + url];
      if (!route) return send(res, 404, { error: 'Not found' });
      if (!pool) return send(res, 200, { db: false, tts: tts.on });
      try {
        const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress);
        const out = await route(req, ip);
        return out.status ? send(res, out.status, out.body) : send(res, 200, out);
      } catch (e) {
        if (e instanceof Fail) return send(res, e.status, { error: e.message });
        console.error(e);
        return send(res, 500, { error: 'Server error. Try again.' });
      }
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }
    // recorded voice files; the strict name pattern keeps requests inside this folder
    const rec = /^\/audio\/(\d{3}\.wav|list\.json)$/.exec(url);
    if (rec) {
      return fs.readFile(path.join(__dirname, 'public', 'audio', rec[1]), (err, file) => {
        if (err) { res.writeHead(404); return res.end(); }
        const head = {
          'Content-Type': rec[1].endsWith('.wav') ? 'audio/wav' : 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff'
        };
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (range && +range[1] < file.length) {
          const from = +range[1];
          const to = Math.min(range[2] ? +range[2] : file.length - 1, file.length - 1);
          res.writeHead(206, { ...head, 'Content-Range': `bytes ${from}-${to}/${file.length}`, 'Content-Length': to - from + 1 });
          return res.end(file.subarray(from, to + 1));
        }
        res.writeHead(200, { ...head, 'Content-Length': file.length });
        res.end(req.method === 'HEAD' ? undefined : file);
      });
    }
    // files the phone needs for notifications and "add to home screen"
    const extra = { '/sw.js': 'text/javascript; charset=utf-8', '/manifest.webmanifest': 'application/manifest+json', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png' };
    if (Object.prototype.hasOwnProperty.call(extra, url)) {
      return fs.readFile(path.join(__dirname, 'public', url.slice(1)), (err, file) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': extra[url], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Length': file.length });
        res.end(req.method === 'HEAD' ? undefined : file);
      });
    }
    if (url !== '/' && url !== '/index.html') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'microphone=(self)',
      Vary: 'Accept-Encoding',
      ...(gzip && { 'Content-Encoding': 'gzip' })
    });
    res.end(req.method === 'HEAD' ? undefined : gzip ? packed : page);
  };
}

async function start(pool, port) {
  if (pool) for (const sql of [...SCHEMA, ...remind.SCHEMA]) await pool.query(sql);
  const push = pool && remind.reminders((sql, args) => pool.query(sql, args).then(r => r.rows));
  const server = http.createServer(createApp(pool, push));
  if (push) {
    const timer = setInterval(() => push.round().catch(e => console.error('Reminders:', e.message)), 60000);
    server.on('close', () => clearInterval(timer));
  }
  await new Promise(resolve => server.listen(port, '0.0.0.0', resolve));
  console.log('Thai for Work on port ' + port + (pool ? ' with database' : ' WITHOUT database: accounts stay on each device'));
  return server;
}

module.exports = { start };

if (require.main === module) {
  let pool = null;
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    pool.on('error', e => console.error('Database connection:', e.message));
  }
  start(pool, process.env.PORT || 3000).catch(e => {
    console.error('Could not start:', e.message);
    process.exit(1);
  });
}
