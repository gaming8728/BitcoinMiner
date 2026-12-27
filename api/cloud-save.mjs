import { gunzipSync } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { createClient } from '@libsql/client/web';

import { createRemoteJWKSet, jwtVerify } from 'jose';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const clientId = '558316321348-k5icb6gqa3b999v9n3gptko2dun0nhft.apps.googleusercontent.com';

const desktopId = '558316321348-4jevpnge41qp0qn6j4odkt957n8m2p2d.apps.googleusercontent.com';
const origins = new Set([
  'https://gaming8728.github.io',
  'https://bitcoinminer-tau.vercel.app',
]);
const maxSaveBytes = 1024 * 1024;
let database;

function openDatabase() {
  if (!database) {
    const client = createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
    database = client.execute(`
      CREATE TABLE IF NOT EXISTS cloud_saves (
        player TEXT NOT NULL,
        slot INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (player, slot)
      )
    `).then(() => client.execute(`
      CREATE TABLE IF NOT EXISTS game_sessions (
        digest TEXT PRIMARY KEY, player TEXT NOT NULL, desktop_key TEXT NOT NULL,
        email TEXT NOT NULL, expires INTEGER NOT NULL
      )
    `)).then(() => client.execute(
      'CREATE INDEX IF NOT EXISTS game_session_expiry ON game_sessions(expires)'
    )).then(async () => {
      // Upgrade older databases once. Keep the most recent login per account.
      const index = await client.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name='one_game_session'");
      if (!index.rows.length) {
        await client.batch([
          `DELETE FROM game_sessions WHERE rowid IN (
            SELECT rowid FROM (
              SELECT rowid, ROW_NUMBER() OVER (PARTITION BY player ORDER BY expires DESC, rowid DESC) AS position
              FROM game_sessions
            ) WHERE position > 1
          )`,
          'CREATE UNIQUE INDEX IF NOT EXISTS one_game_session ON game_sessions(player)',
        ], 'write');
      }
      await client.execute(`CREATE TABLE IF NOT EXISTS game_handoff (
        player TEXT PRIMARY KEY, owner TEXT UNIQUE NOT NULL, deadline INTEGER NOT NULL DEFAULT 0
      )`);
      // Rotation and granting the outgoing game one final upload are one transaction.
      await client.execute(`CREATE TRIGGER IF NOT EXISTS game_handoff_rotate
        AFTER UPDATE OF digest ON game_sessions
        WHEN OLD.digest <> NEW.digest AND OLD.expires > unixepoch()
        BEGIN
          UPDATE game_handoff SET deadline=unixepoch()+18
          WHERE player=OLD.player AND owner=OLD.digest AND deadline=0;
        END`);
      await client.execute(`CREATE TRIGGER IF NOT EXISTS game_handoff_end
        AFTER DELETE ON game_sessions BEGIN
          DELETE FROM game_handoff WHERE player=OLD.player;
        END`);
      return client;
    }).catch(error => {
      database = undefined;
      client.close();
      throw error;
    });
  }
  return database;
}

function respond(res, status, body) {
  return res.status(status).json(body);
}

function validSnapshot(snapshot) {
  try {
    const data = JSON.parse(snapshot);
    return data && Number.isInteger(data.money) && data.money >= 0 &&
      Number.isFinite(data.bitcoin) && data.bitcoin >= 0 &&
      data.items && data.miners && data.farm;
  } catch {
    return false;
  }
}

function validBundle(snapshot, company) {
  try {
    if(company && snapshot.startsWith('gz:'))
      snapshot=gunzipSync(Buffer.from(snapshot.slice(3),'base64'),{maxOutputLength:64*1024*1024}).toString('utf8');
    const bundle = JSON.parse(snapshot);
    if (!bundle?.slots || Array.isArray(bundle.slots) || typeof bundle.slots !== 'object' ||
        !Number.isInteger(bundle.active) || !Object.hasOwn(bundle.slots, bundle.active)) return false;
    return Object.entries(bundle.slots).every(([slot, save]) =>
      /^[1-9][0-9]{0,9}$/.test(slot) && Number(slot) <= 2147483647 &&
      typeof save === 'string' && validSnapshot(save) && (!company || JSON.parse(save).schema === 3));
  } catch {
    return false;
  }
}

export default function handler(req,res) { return handleSave(req,res,false); }
export async function handleSave(req, res, company) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (origin) {
    if (!origins.has(origin)) return respond(res, 403, { error: 'origin' });
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'PUT' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, PUT, POST, OPTIONS');
    return respond(res, 405, { error: 'method' });
  }
  let player, email, locale, expiresAt, desktopKey, session;
  const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization || '')?.[1];
  const digest = value => createHash('sha256').update(value).digest('hex');
  const now = Math.floor(Date.now()/1000);
  const post = req.method === 'POST';
  const final = req.method === 'PUT' && req.query.bundle === '1' && req.query.final === '1';
  if (post && !['login','resume','logout'].includes(req.query.session))
    return respond(res, 400, { error: 'session' });
  if (/^bm1_[A-Za-z0-9_-]{43}$/.test(token)) {
    try {
      const db = await openDatabase();
      if (post && req.query.session === 'resume') {
        // Rotate on cold launch, never on a heartbeat or a save-slot scene reload.
        session = 'bm1_' + randomBytes(32).toString('base64url');
        const resumed = await db.execute({
          sql: 'UPDATE game_sessions SET digest=? WHERE digest=? AND expires>? RETURNING expires',
          args: [digest(session), digest(token), now],
        });
        if (!resumed.rows.length) return respond(res,401,{error:'session_ended'});
        return respond(res,200,{session,expiresAt:resumed.rows[0].expires});
      }
      if (post) {
        if (req.query.session !== 'logout') return respond(res, 400, { error: 'session' });
        await db.execute({ sql: 'DELETE FROM game_sessions WHERE digest=?', args: [digest(token)] });
        return respond(res, 200, { signedOut: true });
      }
      if (req.query.session === 'check' && req.method === 'GET') {
        const check = await db.execute({
          sql: 'SELECT 1 FROM game_sessions WHERE digest=? AND expires>?',
          args: [digest(token),now],
        });
        return check.rows.length ? respond(res,200,{active:true}) : respond(res,401,{error:'session_ended'});
      }
      const {rows} = await db.execute({
        sql: 'SELECT player, desktop_key, email, expires FROM game_sessions WHERE digest=? AND expires>?',
        args: [digest(token), now],
      });
      if (!rows.length) {
        if (!final) return respond(res, 401, { error: 'expired' });
        const grant = await db.execute({
          sql: 'SELECT player FROM game_handoff WHERE owner=? AND deadline>unixepoch()',
          args: [digest(token)],
        });
        if (!grant.rows.length) return respond(res,401,{error:'handoff_ended'});
        player = grant.rows[0].player;
      } else {
        ({ player, email, desktop_key: desktopKey, expires: expiresAt } = rows[0]);
        if (req.method === 'GET' && req.query.join === '1') {
          const claim = await db.execute({
            sql: `INSERT INTO game_handoff(player,owner,deadline)
                  SELECT player,digest,0 FROM game_sessions WHERE player=? AND digest=? AND expires>unixepoch()
                  ON CONFLICT(player) DO UPDATE SET owner=excluded.owner, deadline=0
                  WHERE game_handoff.deadline<=unixepoch() RETURNING player`,
            args: [player,digest(token)],
          });
          if (!claim.rows.length) return respond(res,202,{waiting:true});
        } else if (req.method === 'GET') {
          const pending = await db.execute({
            sql: 'SELECT 1 FROM game_handoff WHERE player=? AND deadline>unixepoch()',
            args: [player],
          });
          if (pending.rows.length) return respond(res,202,{waiting:true});
        }
      }
    } catch {
      return respond(res, 503, { error: 'session_unavailable' });
    }
  } else {
    if (!post || req.query.session !== 'login') return respond(res, 401, { error: 'credential' });
    if (!token || token.split('.').length !== 3) return respond(res, 401, { error: 'credential' });
    try {
      const { payload } = await jwtVerify(token, googleKeys, {
        algorithms: ['RS256'], audience: [clientId, desktopId],
        issuer: ['accounts.google.com', 'https://accounts.google.com'],
        requiredClaims: ['exp', 'sub', 'email'],
      });
      if (!payload.sub || !payload.email || payload.email_verified !== true)
        return respond(res, 401, { error: 'account' });
      player = 'google:' + createHash('sha256').update(payload.sub).digest('hex');
      desktopKey = createHash('sha256').update('google:' + payload.sub).digest('base64url');
      email = payload.email;
      if (typeof payload.locale === "string") locale = payload.locale;
      expiresAt = payload.exp;
    } catch (error) {
      if (error instanceof TypeError || error.code === 'ERR_JWKS_TIMEOUT')
        return respond(res, 503, { error: 'google_unavailable' });
      return respond(res, 401, { error: 'credential' });
    }
  }
  const bundle = req.query.bundle === '1';
  const rawSlot = req.query.slot;
  const slot = company ? -3 : typeof rawSlot === 'string' && /^[1-9][0-9]{0,9}$/.test(rawSlot)
    ? Number(rawSlot) : 0;
  if (slot > 2147483647 || (bundle && rawSlot !== undefined) ||
      (!bundle && slot === 0 && (rawSlot !== undefined || req.method === 'PUT'))) {
    return respond(res, 400, { error: 'slot' });
  }

  try {
    if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
      return respond(res, 503, { error: 'database_unavailable' });
    }
    if (req.method === 'PUT') {
      const { snapshot, revision } = req.body || {};
      if (typeof snapshot !== 'string' || !Number.isSafeInteger(revision) ||
          revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
        return respond(res, 400, { error: 'save' });
      }
      if (Buffer.byteLength(snapshot, 'utf8') > (company ? 4 : 1)*maxSaveBytes) {
        return respond(res, 413, { error: 'size' });
      }
      if (!(bundle ? validBundle(snapshot,company) : validSnapshot(snapshot))) return respond(res, 400, { error: 'save' });
      const db = await openDatabase();
      // Check ownership at commit, including requests already in flight at rotation.
      const guard = `(EXISTS (SELECT 1 FROM game_sessions WHERE player=? AND digest=? AND expires>unixepoch())
        AND NOT EXISTS (SELECT 1 FROM game_handoff WHERE player=? AND deadline>unixepoch())
        OR (?=1 AND EXISTS (SELECT 1 FROM game_handoff WHERE player=? AND owner=? AND deadline>unixepoch())))`;
      const auth = [player,digest(token),player,final?1:0,player,digest(token)];
      const write = revision === 0 ? {
        sql: `INSERT INTO cloud_saves (player, slot, snapshot, revision)
              SELECT ?, ?, ?, 1 WHERE ${guard} ON CONFLICT (player, slot) DO NOTHING
              RETURNING slot, revision, updated_at`,
        args: [player,slot,snapshot,...auth],
      } : {
        sql: `UPDATE cloud_saves SET snapshot = ?, revision = revision + 1,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE player = ? AND slot = ? AND revision = ? AND ${guard}
              RETURNING slot, revision, updated_at`,
        args: [snapshot,player,slot,revision,...auth],
      };
      const result = final ? (await db.batch([write,{
        sql: 'DELETE FROM game_handoff WHERE player=? AND owner=?',
        args: [player,digest(token)],
      }], 'write'))[0] : await db.execute(write);
      if (!result.rows.length) return respond(res, 409, { error: 'conflict' });
      return respond(res, 200, result.rows[0]);
    }

    const db = await openDatabase();
    if (post) {
      await db.execute({ sql: 'DELETE FROM game_sessions WHERE expires<=?', args: [now] });
      session = 'bm1_' + randomBytes(32).toString('base64url');
      expiresAt = now + 30 * 86400;
      await db.execute({
        sql: `INSERT INTO game_sessions (digest,player,desktop_key,email,expires) VALUES (?,?,?,?,?)
              ON CONFLICT(player) DO UPDATE SET digest=excluded.digest, desktop_key=excluded.desktop_key,
              email=excluded.email, expires=excluded.expires`,
        args: [digest(session),player,desktopKey,email,expiresAt],
      });
      return respond(res,200,{session,expiresAt});
    }
    if (bundle) {
      const download = req.query.snapshot === '1';
      const { rows: current } = await db.execute({
        sql: download
          ? 'SELECT revision, updated_at, snapshot FROM cloud_saves WHERE player = ? AND slot = ?'
          : 'SELECT revision, updated_at FROM cloud_saves WHERE player = ? AND slot = ?',
        args: [player,slot],
      });
      let backup = current[0] ?? null;
      if (company && !backup && download) return respond(res,404,{error:"missing"});
      if (!backup && download) {
        const { rows: legacy } = await db.execute({
          sql: 'SELECT slot, updated_at, snapshot FROM cloud_saves WHERE player = ? AND slot > 0 ORDER BY updated_at DESC, slot',
          args: [player],
        });
        if (!legacy.length) return respond(res, 404, { error: 'missing' });
        backup = {
          revision: 0,
          updated_at: legacy[0].updated_at,
          snapshot: JSON.stringify({
            active: legacy[0].slot,
            slots: Object.fromEntries(legacy.map(row => [row.slot, row.snapshot])),
          }),
        };
      }
      if (download) return respond(res, 200, { ...backup, email });
      if (!backup && !company) {
        const { rows: legacy } = await db.execute({
          sql: 'SELECT MAX(updated_at) AS updated_at FROM cloud_saves WHERE player = ? AND slot > 0',
          args: [player],
        });
        if (legacy[0]?.updated_at) backup = { revision: 0, updated_at: legacy[0].updated_at };
      }
      return respond(res, 200, {
        backup,
        email,
        profile: player, desktopKey, expiresAt, locale,
      });
    }
    if (slot === 0) {
      const result = await db.execute({
        sql: 'SELECT slot, revision, updated_at FROM cloud_saves WHERE player = ? AND slot > 0 ORDER BY slot',
        args: [player],
      });
      return respond(res, 200, { slots: result.rows, email });
    }
    const result = await db.execute({
      sql: 'SELECT slot, revision, updated_at, snapshot FROM cloud_saves WHERE player = ? AND slot = ?',
      args: [player, slot],
    });
    if (!result.rows.length) return respond(res, 404, { error: 'missing' });
    return respond(res, 200, result.rows[0]);
  } catch (error) {
    console.error('Cloud save database request failed', error?.code || error?.name);
    return respond(res, 503, { error: 'database_unavailable' });
  }
}
