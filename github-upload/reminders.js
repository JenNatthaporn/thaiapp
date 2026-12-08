// Daily "come back and study" notifications (Web Push, no extra packages).
// The push carries no content: the service worker (public/sw.js) holds the words,
// so no personal data goes through the browser maker's push service.
const crypto = require('crypto');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS app_keys (
     name text PRIMARY KEY,
     value text NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS push_subs (
     endpoint text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     minute integer NOT NULL,
     zone integer NOT NULL,
     last_sent text NOT NULL
   )`
];

// only the browser makers' push services, so the server cannot be pointed anywhere else
const HOSTS = /^(fcm\.googleapis\.com|[a-z0-9.-]+\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com)$/;
function allowed(endpoint) {
  try {
    const u = new URL(endpoint);
    return endpoint.length < 1000 && u.protocol === 'https:' && !u.port && HOSTS.test(u.hostname);
  } catch (e) { return false; }
}

const b64 = v => Buffer.from(v).toString('base64url');

async function loadKeys(query) {
  const read = () => query("SELECT value FROM app_keys WHERE name = 'vapid'", []);
  let [row] = await read();
  if (!row) {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await query("INSERT INTO app_keys (name, value) VALUES ('vapid', $1) ON CONFLICT (name) DO NOTHING",
      [JSON.stringify(privateKey.export({ format: 'jwk' }))]);
    [row] = await read();
  }
  const jwk = JSON.parse(row.value);
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  return { key: crypto.createPrivateKey({ key: jwk, format: 'jwk' }), publicKey: b64(point) };
}

function authorization(keys, endpoint, contact) {
  const data = b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' +
    b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact }));
  const sign = crypto.sign('sha256', Buffer.from(data), { key: keys.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${data}.${b64(sign)}, k=${keys.publicKey}`;
}

// the learner's own date and minute of the day; zone is minutes ahead of UTC
function localTime(now, zone) {
  const d = new Date(now.getTime() + zone * 60000);
  return {
    day: `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`, // same form as the app uses
    minute: d.getUTCHours() * 60 + d.getUTCMinutes()
  };
}

function reminders(query, post = fetch) {
  const contact = process.env.APP_URL || 'https://thaiapp2026.up.railway.app';
  let keys = null;
  const ready = async () => keys || (keys = await loadKeys(query));

  async function send(endpoint) {
    const k = await ready();
    const r = await post(endpoint, {
      method: 'POST',
      headers: { Authorization: authorization(k, endpoint, contact), TTL: '3600', Urgency: 'normal' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    // the phone has dropped this subscription
    if (r.status === 404 || r.status === 410) await query('DELETE FROM push_subs WHERE endpoint = $1', [endpoint]);
    return r.status >= 200 && r.status < 300;
  }

  // sends to everyone whose time has come (within the hour) and who has not studied today
  async function round(now = new Date()) {
    const subs = await query('SELECT p.*, a.data FROM push_subs p JOIN accounts a ON a.id = p.account_id', []);
    let sent = 0;
    for (const s of subs) {
      const t = localTime(now, s.zone);
      if (s.last_sent === t.day || t.minute < s.minute || t.minute >= s.minute + 60) continue;
      let studied = false;
      try { studied = !!(JSON.parse(s.data).days || {})[t.day]; } catch (e) {}
      if (studied) continue;
      await query('UPDATE push_subs SET last_sent = $1 WHERE endpoint = $2', [t.day, s.endpoint]);
      try { if (await send(s.endpoint)) sent++; } catch (e) { console.error('Reminder not sent:', e.message); }
    }
    return sent;
  }

  return { ready, send, round };
}

module.exports = { SCHEMA, reminders, allowed, localTime };
