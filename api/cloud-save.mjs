import { createHash } from 'node:crypto';
import { createClient } from '@libsql/client/web';

import { createRemoteJWKSet, jwtVerify } from 'jose';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const clientId = '558316321348-k5icb6gqa3b999v9n3gptko2dun0nhft.apps.googleusercontent.com';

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
    `).then(() => client).catch(error => {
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

function validBundle(snapshot) {
  try {
    const bundle = JSON.parse(snapshot);
    if (!bundle?.slots || Array.isArray(bundle.slots) || typeof bundle.slots !== 'object' ||
        !Number.isInteger(bundle.active) || !Object.hasOwn(bundle.slots, bundle.active)) return false;
    return Object.entries(bundle.slots).every(([slot, save]) =>
      /^[1-9][0-9]{0,9}$/.test(slot) && Number(slot) <= 2147483647 &&
      typeof save === 'string' && validSnapshot(save));
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (origin) {
    if (!origins.has(origin)) return respond(res, 403, { error: 'origin' });
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'PUT') {
    res.setHeader('Allow', 'GET, PUT, OPTIONS');
    return respond(res, 405, { error: 'method' });
  }
  const key = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
  let player, email;
  if (key) {
    player = createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex');
  } else {
    const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization || '')?.[1];
    if (!token) return respond(res, 401, { error: 'credential' });
    try {
      const { payload } = await jwtVerify(token, googleKeys, {
        algorithms: ['RS256'], audience: clientId,
        issuer: ['accounts.google.com', 'https://accounts.google.com'],
        requiredClaims: ['exp', 'sub', 'email'],
      });
      if (!payload.sub || !payload.email || payload.email_verified !== true)
        return respond(res, 401, { error: 'account' });
      player = 'google:' + createHash('sha256').update(payload.sub).digest('hex');
      email = payload.email;
    } catch (error) {
      if (error instanceof TypeError || error.code === 'ERR_JWKS_TIMEOUT')
        return respond(res, 503, { error: 'google_unavailable' });
      return respond(res, 401, { error: 'credential' });
    }
  }
  const bundle = req.query.bundle === '1';
  const rawSlot = req.query.slot;
  const slot = typeof rawSlot === 'string' && /^[1-9][0-9]{0,9}$/.test(rawSlot)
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
      if (Buffer.byteLength(snapshot, 'utf8') > maxSaveBytes) {
        return respond(res, 413, { error: 'size' });
      }
      if (!(bundle ? validBundle(snapshot) : validSnapshot(snapshot))) return respond(res, 400, { error: 'save' });
      const db = await openDatabase();
      const result = await db.execute(revision === 0 ? {
        sql: `INSERT INTO cloud_saves (player, slot, snapshot, revision)
              VALUES (?, ?, ?, 1) ON CONFLICT (player, slot) DO NOTHING
              RETURNING slot, revision, updated_at`,
        args: [player, slot, snapshot],
      } : {
        sql: `UPDATE cloud_saves SET snapshot = ?, revision = revision + 1,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE player = ? AND slot = ? AND revision = ?
              RETURNING slot, revision, updated_at`,
        args: [snapshot, player, slot, revision],
      });
      if (!result.rows.length) return respond(res, 409, { error: 'conflict' });
      return respond(res, 200, result.rows[0]);
    }

    const db = await openDatabase();
    if (bundle) {
      const download = req.query.snapshot === '1';
      const { rows: current } = await db.execute({
        sql: download
          ? 'SELECT revision, updated_at, snapshot FROM cloud_saves WHERE player = ? AND slot = 0'
          : 'SELECT revision, updated_at FROM cloud_saves WHERE player = ? AND slot = 0',
        args: [player],
      });
      let backup = current[0] ?? null;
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
      if (!backup) {
        const { rows: legacy } = await db.execute({
          sql: 'SELECT MAX(updated_at) AS updated_at FROM cloud_saves WHERE player = ? AND slot > 0',
          args: [player],
        });
        if (legacy[0]?.updated_at) backup = { revision: 0, updated_at: legacy[0].updated_at };
      }
      return respond(res, 200, {
        backup,
        email,
        profile: email ? player : undefined,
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
