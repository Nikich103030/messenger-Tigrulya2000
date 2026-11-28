const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const serverFile = path.resolve(process.env.TEST_SERVER_FILE || path.join(__dirname, '..', 'server.js'));

function seedLegacyDatabase(file, dates) {
  const db = new Database(file);
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at TEXT NOT NULL, pin TEXT);
      CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
        username TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT);
    `);
    const user = db.prepare("INSERT INTO users VALUES (?, ?, 'unused', 'unused', ?, ?)");
    user.run(1, 'legacy_user', dates.oldest, '12345678');
    user.run(2, 'legacy_fallback', dates.oldest, '87654321');
    db.exec('ALTER TABLE users ADD COLUMN show_pin INTEGER NOT NULL DEFAULT 1');
    db.exec('UPDATE users SET show_pin = 0 WHERE id = 2');
    const session = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
    session.run('old-expired-newer', 1, 'legacy_user', dates.oldest, dates.expiredSeen);
    session.run('old-live', 1, 'legacy_user', dates.live, dates.live);
    session.run('old-expired-older', 1, 'legacy_user', dates.oldest, dates.oldest);
    session.run('old-without-seen', 2, 'legacy_fallback', dates.oldest, null);
  } finally {
    db.close();
  }
}

async function startServer(t, seed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tigrulya-privacy-'));
  const file = path.join(dir, 'chat.db');
  if (seed) seed(file);
  const child = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: '0', DB_FILE: file },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    try {
      await closed;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const base = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const address = stdout.match(/http:\/\/localhost:(\d+)/);
      if (address) resolve('http://127.0.0.1:' + address[1]);
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => reject(new Error(`Server exited (${code}): ${stderr}`)));
  });

  async function request(method, route, token, body, expectedStatus = 200) {
    const response = await fetch(base + route, {
      method,
      headers: {
        ...(token ? { 'X-Session-Token': token } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(3000)
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, `${method} ${route}: ${JSON.stringify(data)}`);
    assert.equal(data.ok, expectedStatus === 200);
    return data;
  }
  return { file, request };
}

const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
const day = 24 * 60 * 60 * 1000;
const password = 'temporary-123';

async function register(request, username) {
  return (await request('POST', '/api/register', null, { username, password })).token;
}

function assertHidden(profile) {
  for (const field of ['birth_date', 'last_seen_at', 'pin']) {
    assert.equal(Object.hasOwn(profile, field), false, field);
  }
}

test('profile date validation, WinForms compatibility, friendship privacy and logout across sessions', { timeout: 15000 }, async (t) => {
  const { request } = await startServer(t);
  const owner = await register(request, 'date_owner');
  const viewer = await register(request, 'date_viewer');
  const initial = (await request('GET', '/api/me', owner)).profile;
  const userRoute = `/api/profile/user/${initial.id}`;
  const pinRoute = `/api/profile/pin/${initial.pin}`;
  assert.match(initial.pin, /^\d{8}$/);
  assert.equal(initial.birth_date, '');
  assert.equal(new Date(initial.last_seen_at).toISOString(), initial.last_seen_at);

  assert.equal((await request('PUT', '/api/profile', owner, { birth_date: '29.02.2000' })).profile.birth_date, '29.02.2000');
  for (const birth_date of ['29.02', '1.02.2000', '29.02.1900', '29.02.2001', '2000-02-29', '30.02.2000', '31.04.2000', '00.12.2000', '01.00.2000', '01.13.2000', '01.01.0000', '01.01.9999', '29.02.2000\n', ' ', 2902, null, []]) {
    await request('PUT', '/api/profile', owner, { birth_date, status: 'not saved' }, 400);
  }
  const unchanged = (await request('GET', '/api/profile', owner)).profile;
  assert.equal(unchanged.birth_date, '29.02.2000');
  assert.equal(unchanged.status, '');
  const legacyPut = (await request('PUT', '/api/profile', owner, { status: 'saved', about: 'old client' })).profile;
  assert.equal(legacyPut.status, 'saved');
  assert.equal(legacyPut.birth_date, '29.02.2000');
  const viewerProfile = (await request('GET', '/api/me', viewer)).profile;

  for (const route of [userRoute, pinRoute]) assertHidden((await request('GET', route, viewer)).profile);
  const sent = await request('POST', '/api/friends', viewer, { pin: initial.pin });
  assert.equal(sent.requested, true);
  assertHidden((await request('GET', userRoute, viewer)).profile);
  const accepted = await request('POST', '/api/friends', owner, { pin: viewerProfile.pin });
  assert.equal(accepted.accepted, true);

  const secondToken = (await request('POST', '/api/login', null, { username: 'date_owner', password })).token;
  const last = (await request('GET', '/api/profile', secondToken)).profile.last_seen_at;
  for (const route of [userRoute, pinRoute]) {
    const friend = (await request('GET', route, viewer)).profile;
    assert.equal(friend.is_friend, true);
    assert.equal(friend.birth_date, '29.02.2000');
    assert.equal(friend.last_seen_at, last);
    assert.equal(friend.online, true);
    assert.equal(Object.hasOwn(friend, 'pin'), false);
  }
  await request('POST', '/api/logout', secondToken);
  await request('GET', '/api/me', secondToken, undefined, 401);
  const stillOnline = (await request('GET', userRoute, viewer)).profile;
  assert.equal(stillOnline.online, true);
  assert.equal(stillOnline.last_seen_at, last);
  await request('POST', '/api/logout', owner);
  const offline = (await request('GET', userRoute, viewer)).profile;
  assert.equal(offline.online, false);
  assert.equal(offline.last_seen_at, last);

  const relogin = (await request('POST', '/api/login', null, { username: 'date_owner', password })).token;
  assert.equal((await request('PUT', '/api/profile', relogin, { birth_date: '' })).profile.birth_date, '');
  assert.equal((await request('GET', userRoute, viewer)).profile.birth_date, '');
  await request('DELETE', `/api/friends/${initial.id}`, viewer);
  for (const route of [userRoute, pinRoute]) assertHidden((await request('GET', route, viewer)).profile);
});

test('show_pin opts in to publishing the PIN to authenticated profile viewers', { timeout: 15000 }, async (t) => {
  const { file, request } = await startServer(t);
  const owner = await register(request, 'pin_owner');
  const viewer = await register(request, 'pin_viewer');
  const initial = (await request('GET', '/api/profile', owner)).profile;
  assert.equal(initial.show_pin, false);
  assert.match(initial.pin, /^\d{8}$/);

  const routes = [`/api/profile/user/${initial.id}`, `/api/profile/pin/${initial.pin}`];
  async function assertVisibility(isFriend, published) {
    for (const route of routes) {
      const { profile } = await request('GET', route, viewer);
      assert.equal(profile.id, initial.id);
      assert.equal(profile.is_friend, isFriend);
      assert.equal(Object.hasOwn(profile, 'show_pin'), false);
      assert.equal(Object.hasOwn(profile, 'pin'), published);
      if (published) assert.equal(profile.pin, initial.pin);
      if (!isFriend) {
        assert.equal(Object.hasOwn(profile, 'birth_date'), false);
        assert.equal(Object.hasOwn(profile, 'last_seen_at'), false);
      }
    }
  }

  const update = async (body) => (await request('PUT', '/api/profile', owner, body)).profile;
  await assertVisibility(false, false);
  for (const show_pin of [null, 0, 1, 'false', {}, []]) {
    await request('PUT', '/api/profile', owner, { show_pin }, 400);
  }
  await assertVisibility(false, false);

  const published = await update({ show_pin: true, birth_date: '29.02.2000' });
  assert.equal(published.show_pin, true);
  assert.equal(published.pin, initial.pin);
  assert.equal((await update({ status: 'legacy client update' })).show_pin, true);
  await assertVisibility(false, true);
  for (const route of routes) await request('GET', route, null, undefined, 401);

  assert.equal((await request('POST', '/api/friends', viewer, { pin: initial.pin })).requested, true);
  const viewerProfile = (await request('GET', '/api/profile', viewer)).profile;
  assert.equal(viewerProfile.show_pin, false);
  assert.equal((await request('POST', '/api/friends', owner, { pin: viewerProfile.pin })).accepted, true);
  await assertVisibility(true, true);

  const db = new Database(file, { readonly: true });
  try {
    const readPublicPin = db.prepare('SELECT public_pin FROM users WHERE id = ?').pluck();
    assert.equal(readPublicPin.get(initial.id), 1);
    const hidden = await update({ show_pin: false });
    assert.equal(hidden.show_pin, false);
    assert.equal(hidden.pin, initial.pin);
    assert.equal(readPublicPin.get(initial.id), 0);
  } finally {
    db.close();
  }
  await assertVisibility(true, false);
  const saved = (await request('GET', '/api/me', owner)).profile;
  assert.equal(saved.show_pin, false);
  assert.equal(saved.pin, initial.pin);
});

test('migration and session expiry retain the maximum timestamp without making archived users online', { timeout: 15000 }, async (t) => {
  const dates = { oldest: isoAgo(9 * day), expiredSeen: isoAgo(60_000), live: isoAgo(120_000) };
  const { file, request } = await startServer(t, (dbFile) => seedLegacyDatabase(dbFile, dates));
  function query(sql, ...params) {
    const db = new Database(file);
    try {
      return /^SELECT/i.test(sql) ? db.prepare(sql).pluck().get(...params) : db.prepare(sql).run(...params);
    } finally {
      db.close();
    }
  }
  const archived = (id) => query('SELECT archived_last_seen_at FROM users WHERE id = ?', id);
  assert.equal(archived(1), dates.expiredSeen);
  assert.equal(archived(2), dates.oldest);
  assert.equal(query('SELECT show_pin FROM users WHERE id = ?', 1), 1);
  assert.equal(query('SELECT show_pin FROM users WHERE id = ?', 2), 0);
  for (const id of [1, 2]) assert.equal(query('SELECT public_pin FROM users WHERE id = ?', id), 0);

  const viewer = await register(request, 'legacy_viewer');
  for (const route of ['/api/profile/user/1', '/api/profile/pin/12345678', '/api/profile/user/2', '/api/profile/pin/87654321']) {
    const { profile } = await request('GET', route, viewer);
    assertHidden(profile);
    assert.equal(Object.hasOwn(profile, 'show_pin'), false);
  }
  // These are existing friendships in the legacy data, without touching any of the legacy sessions.
  query('INSERT INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?), (?, ?, ?)',
    3, 1, dates.oldest, 3, 2, dates.oldest);
  const legacy = async () => (await request('GET', '/api/profile/user/1', viewer)).profile;
  assert.equal((await legacy()).online, true);
  assert.equal((await legacy()).last_seen_at, dates.expiredSeen);
  await request('POST', '/api/logout', 'old-live');
  const expiredButNotCleaned = await legacy();
  assert.equal(expiredButNotCleaned.online, false);
  assert.equal(expiredButNotCleaned.last_seen_at, dates.expiredSeen);

  // A post-migration session that expires by age before its latest activity is archived.
  const latest = isoAgo(500);
  query('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)', 'new-expired', 1, 'legacy_user', dates.oldest, latest);
  await request('GET', '/api/me', 'new-expired', undefined, 401);
  assert.equal(archived(1), latest);
  const latestBulk = new Date(Date.parse(latest) + 1).toISOString();
  query('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)', 'new-bulk-expired', 2, 'legacy_fallback', dates.oldest, latestBulk);
  assert.equal((await request('GET', '/api/stats')).online, 1);
  assert.equal(query('SELECT COUNT(*) FROM sessions WHERE user_id IN (1, 2)'), 0);
  assert.equal(archived(2), latestBulk);
  assert.equal((await legacy()).last_seen_at, latest);
  assert.equal((await legacy()).online, false);
  const fallback = (await request('GET', '/api/profile/user/2', viewer)).profile;
  assert.equal(fallback.last_seen_at, latestBulk);
  assert.equal(fallback.online, false);
});
