import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { hashPassword } from '../src/accounts.js';
import { migrate } from '../src/db.js';
import { createApp } from '../src/http.js';
import { createCode, exchangeCode, loadToken } from '../src/oauth.js';
import { buildBefore, buildRoutes } from '../src/server.js';
import { openSession } from '../src/sessions.js';
import { createTestDatabase } from './helpers/db.js';

const config = { origin: 'http://localhost', rpID: 'localhost', secretKey: Buffer.alloc(32, 7) };
let dataDir;
let testDb;
let pool;
let server;
let base;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'fdl-admin-'));
  config.dataDir = dataDir;
  testDb = await createTestDatabase();
  pool = testDb.pool;
  await migrate(pool);
  server = createApp({ routes: buildRoutes(pool, () => {}, config, {}), log: () => {}, before: buildBefore(pool, config) })
    .listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await testDb.drop();
  await rm(dataDir, { recursive: true, force: true });
});

const post = (path, form, cookie) => fetch(`${base}${path}`, {
  method: 'POST',
  redirect: 'manual',
  headers: { origin: config.origin, 'content-type': 'application/x-www-form-urlencoded', cookie },
  body: new URLSearchParams(form),
});
const get = (path, cookie) => fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });

let n = 0;
async function account(role, name = `Compte ${++n}`) {
  const { rows } = await pool.query(
    'INSERT INTO accounts (email, display_name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
    [`a${++n}-${role}@example.org`, name, await hashPassword('un mot de passe solide'), role]
  );
  const id = rows[0].id;
  if (role === 'admin' || role === 'moderator') {
    await pool.query("INSERT INTO passkeys (id, account_id, public_key, counter, name) VALUES ($1, $2, '\\x01', 0, 'k')", [`k${id}`, id]);
  }
  return id;
}
async function login(id, { elevated = false } = {}) {
  const token = await openSession(pool, id, { mfaOk: true });
  if (elevated) {
    await pool.query("UPDATE sessions SET elevated_until = now() + interval '5 minutes' WHERE account_id = $1", [id]);
  }
  return `fdl_session=${token}`;
}
const adminLog = async () => (await pool.query('SELECT * FROM admin_log ORDER BY id')).rows;
const secLog = async () => (await readFile(join(dataDir, 'logs', 'securite.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
const roleOf = async (id) => (await pool.query('SELECT role FROM accounts WHERE id = $1', [id])).rows[0].role;

describe('admin access', () => {
  it('refuses members and moderators, serves a full admin', async () => {
    const paths = ['/admin', '/admin/invitations', '/admin/comptes', '/admin/journal', '/admin/confirmation', '/admin/etat'];
    for (const role of ['member', 'moderator']) {
      const cookie = await login(await account(role));
      for (const path of paths) assert.equal((await get(path, cookie)).status, 403, `${role} ${path}`);
    }
    const cookie = await login(await account('admin'));
    for (const path of paths) assert.equal((await get(path, cookie)).status, 200, path);
  });
});

describe('service status', () => {
  const backup = async (name, manifest) => {
    await mkdir(join(dataDir, 'backups', name, 'files'), { recursive: true });
    if (manifest) await writeFile(join(dataDir, 'backups', name, 'manifest.json'), JSON.stringify({ format: 1, files: {}, ...manifest }));
  };

  it('says when there is no backup at all', async () => {
    const text = await (await get('/admin/etat', await login(await account('admin')))).text();
    assert.match(text, /Schéma de la base : \d+ \(à jour\)/);
    assert.match(text, /Aucune sauvegarde complète/);
  });

  it('lists backups newest first, flags an incomplete one and a stale last backup, counts photos', async () => {
    await backup('fdl-backup-2026-11-01T030000.000Z', { schemaVersion: 7, createdAt: '2026-11-01T03:00:00.000Z' });
    await backup('fdl-backup-2026-11-02T030000.000Z', null);
    await backup('pas-une-sauvegarde', null);
    await mkdir(join(dataDir, 'photos'));
    await writeFile(join(dataDir, 'photos', `${'a'.repeat(64)}.jpg`), Buffer.alloc(1500));
    await writeFile(join(dataDir, 'photos', `${'b'.repeat(64)}.jpg`), Buffer.alloc(500));
    const text = await (await get('/admin/etat', await login(await account('admin')))).text();
    assert.match(text, /fdl-backup-2026-11-02T030000\.000Z<\/td><td>incomplète[\s\S]*fdl-backup-2026-11-01T030000\.000Z<\/td><td>complète/);
    assert.doesNotMatch(text, /pas-une-sauvegarde/);
    assert.match(text, /La dernière sauvegarde complète date de plus de 7 jours/);
    assert.match(text, /Photos : 2 \(2 Ko\)/);
  });

  it('does not warn when the last complete backup is recent', async () => {
    const now = new Date().toISOString();
    await backup(`fdl-backup-${now.replaceAll(':', '')}`, { schemaVersion: 7, createdAt: now });
    const text = await (await get('/admin/etat', await login(await account('admin')))).text();
    assert.doesNotMatch(text, /Aucune sauvegarde complète|plus de 7 jours/);
  });
});

describe('accounts', () => {
  it('asks for confirmation, then changes a role and logs it twice', async () => {
    const adminId = await account('admin');
    const target = await account('member');
    const cookie = await login(adminId);
    const early = await post('/admin/comptes/role', { id: target, role: 'adherent' }, cookie);
    assert.equal(early.status, 303);
    assert.ok(early.headers.get('location').startsWith('/admin/confirmation?retour='));
    assert.equal(await roleOf(target), 'member');
    await pool.query("UPDATE sessions SET elevated_until = now() + interval '5 minutes'");
    assert.equal((await post('/admin/comptes/role', { id: target, role: 'adherent' }, cookie)).status, 303);
    assert.equal(await roleOf(target), 'adherent');
    const [row] = await adminLog();
    assert.equal(row.action, 'role_changed');
    assert.equal(row.target, String(target));
    assert.equal(row.actor_id, adminId);
    assert.ok((await secLog()).some((l) => l.event === 'role_changed' && l.to === 'adherent'));
  });

  it('refuses to demote the last admin, even when two admins demote each other at once', async () => {
    const a = await account('admin');
    const b = await account('admin');
    const cookieA = await login(a, { elevated: true });
    const cookieB = await login(b, { elevated: true });
    const results = await Promise.all([
      post('/admin/comptes/role', { id: b, role: 'member' }, cookieA),
      post('/admin/comptes/role', { id: a, role: 'member' }, cookieB),
    ]);
    // The loser is refused by the guard (409), or already demoted when its request is read (403).
    assert.equal(results.filter((r) => r.status === 303).length, 1);
    assert.ok(results.every((r) => [303, 403, 409].includes(r.status)));
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM accounts WHERE role = 'admin'")).rows[0].n, 1);
    const survivor = (await roleOf(a)) === 'admin' ? a : b;
    const refused = await post('/admin/comptes/role', { id: survivor, role: 'member' }, survivor === a ? cookieA : cookieB);
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /au moins un administrateur/);
  });

  it('bans (sessions gone, self-ban refused) and unbans, with both logs', async () => {
    const adminId = await account('admin');
    const target = await account('member');
    const cookie = await login(adminId, { elevated: true });
    await login(target);
    const challenge = createHash('sha256').update('v'.repeat(43)).digest('base64url');
    const link = { accountId: target, clientId: 'https://manger.exemple.fr', redirectUri: 'https://manger.exemple.fr/r', challenge };
    const linked = await exchangeCode(pool, { code: await createCode(pool, link), clientId: link.clientId, redirectUri: link.redirectUri, verifier: 'v'.repeat(43) });
    await createCode(pool, link);
    assert.equal((await post('/admin/comptes/bannir', { id: adminId }, cookie)).status, 409);
    assert.equal((await post('/admin/comptes/bannir', { id: target }, cookie)).status, 303);
    assert.equal((await pool.query('SELECT 1 FROM oauth_codes WHERE account_id = $1', [target])).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM sessions WHERE account_id = $1', [target])).rowCount, 0);
    assert.notEqual((await pool.query('SELECT banned_at FROM accounts WHERE id = $1', [target])).rows[0].banned_at, null);
    assert.equal((await post('/admin/comptes/debannir', { id: target }, cookie)).status, 303);
    assert.equal(await loadToken(pool, linked), null);
    assert.equal((await fetch(`${base}/api/v1/mes-recettes`, { headers: { authorization: `Bearer ${linked}` } })).status, 401);
    assert.deepEqual((await adminLog()).map((r) => r.action), ['account_banned', 'account_unbanned']);
    assert.deepEqual((await secLog()).map((l) => l.event).filter((e) => e.startsWith('account_')), ['account_banned', 'account_unbanned']);
  });

  it('creates a reset link shown once, logged', async () => {
    const adminId = await account('admin');
    const target = await account('member');
    const cookie = await login(adminId, { elevated: true });
    const page = await (await post('/admin/comptes/reinitialiser', { id: target }, cookie)).text();
    const code = /\/reinitialisation\?code=([\w-]+)/.exec(page)[1];
    assert.equal((await get(`/reinitialisation?code=${code}`)).status, 200);
    assert.equal((await adminLog())[0].action, 'access_reset');
    assert.ok(!(await (await get('/admin/journal', cookie)).text()).includes(code));
  });

  it('escapes display names', async () => {
    const cookie = await login(await account('admin'));
    await account('member', '<img src=x onerror=alert(1)>');
    const page = await (await get('/admin/comptes', cookie)).text();
    assert.ok(!page.includes('<img src=x'));
    assert.ok(page.includes('&lt;img src=x onerror=alert(1)&gt;'));
  });
});

describe('universes', () => {
  it('adds a universe that shows in the search filter, renames it, logs each save', async () => {
    const cookie = await login(await account('admin'));
    assert.equal((await post('/admin/univers', { slug: 'monde', label: 'Cuisine du monde' }, cookie)).status, 303);
    assert.ok((await (await get('/recherche', cookie)).text()).includes('Cuisine du monde'));
    assert.equal((await post('/admin/univers', { slug: 'monde', label: 'Autour du monde' }, cookie)).status, 303);
    const page = await (await get('/admin/univers', cookie)).text();
    assert.ok(page.includes('Autour du monde') && !page.includes('Cuisine du monde'));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM universes')).rows[0].n, 1);
    assert.deepEqual((await adminLog()).map((r) => [r.action, r.target]), [['universe_saved', 'monde'], ['universe_saved', 'monde']]);
  });

  it('refuses a bad slug or label with 400, and anyone but an admin with 403', async () => {
    const cookie = await login(await account('admin'));
    for (const form of [{ slug: 'Monde !', label: 'x' }, { slug: 'monde', label: '' }, { slug: 'monde', label: 'x'.repeat(41) }]) {
      assert.equal((await post('/admin/univers', form, cookie)).status, 400);
    }
    assert.equal((await pool.query('SELECT 1 FROM universes')).rowCount, 0);
    const moderator = await login(await account('moderator'));
    assert.equal((await get('/admin/univers', moderator)).status, 403);
    assert.equal((await post('/admin/univers', { slug: 'monde', label: 'Monde' }, moderator)).status, 403);
  });

  it('escapes labels', async () => {
    const cookie = await login(await account('admin'));
    await post('/admin/univers', { slug: 'x', label: '<b>x</b>' }, cookie);
    assert.ok(!(await (await get('/admin/univers', cookie)).text()).includes('<b>x</b>'));
  });
});

describe('invitations', () => {
  it('shows the link once, never lists a token, revokes by hash', async () => {
    const cookie = await login(await account('admin'));
    const page = await (await post('/admin/invitations', { role: 'member', note: '<b>Léa</b>' }, cookie)).text();
    const code = /\/inscription\?code=([\w-]+)/.exec(page)[1];
    assert.ok(page.includes('Copier'));
    const list = await (await get('/admin/invitations', cookie)).text();
    assert.ok(!list.includes(code));
    assert.ok(list.includes('&lt;b&gt;Léa&lt;/b&gt;') && list.includes('en attente'));
    const id = /name="id" value="([0-9a-f]{64})"/.exec(list)[1];
    assert.equal((await post('/admin/invitations/revoquer', { id }, cookie)).status, 303);
    assert.equal((await get(`/inscription?code=${code}`)).status, 410);
    assert.ok((await (await get('/admin/invitations', cookie)).text()).includes('révoquée'));
  });

  it('logs staff invitations, created and revoked, without the token', async () => {
    const cookie = await login(await account('admin'), { elevated: true });
    await post('/admin/invitations', { role: 'member' }, cookie);
    const page = await (await post('/admin/invitations', { role: 'moderator' }, cookie)).text();
    const code = /\/inscription\?code=([\w-]+)/.exec(page)[1];
    const [created] = await adminLog();
    assert.equal((await adminLog()).length, 1);
    assert.equal(created.action, 'invitation_created');
    assert.deepEqual(created.detail, { role: 'moderator' });
    const list = await (await get('/admin/invitations', cookie)).text();
    const id = [...list.matchAll(/name="id" value="([0-9a-f]{64})"/g)].map((m) => m[1]).find((h) => h.startsWith(created.target));
    assert.ok(id);
    await post('/admin/invitations/revoquer', { id }, cookie);
    assert.deepEqual((await adminLog()).map((l) => l.action), ['invitation_created', 'invitation_revoked']);
    const lines = (await secLog()).filter((l) => l.event.startsWith('invitation_'));
    assert.deepEqual(lines.map((l) => [l.event, l.role, l.targetId]),
      [['invitation_created', 'moderator', created.target], ['invitation_revoked', 'moderator', created.target]]);
    assert.ok(!(await readFile(join(dataDir, 'logs', 'securite.log'), 'utf8')).includes(code));
  });

  it('needs a recent confirmation for a staff invitation only', async () => {
    const cookie = await login(await account('admin'));
    assert.equal((await post('/admin/invitations', { role: 'admin' }, cookie)).status, 303);
    assert.equal((await post('/admin/invitations', { role: 'adherent' }, cookie)).status, 200);
    assert.equal((await pool.query('SELECT 1 FROM access_links')).rowCount, 1);
  });
});
