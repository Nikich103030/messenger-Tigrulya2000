const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const serverFile = path.resolve(process.env.TEST_SERVER_FILE || path.join(__dirname, '..', 'server.js'));

test('profile post undo physically deletes, preserves the row, and is session-bound and single-use', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tigrulya-post-undo-'));
  const dbFile = path.join(dir, 'chat.db');
  const server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: '0', DB_FILE: dbFile },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(server, 'close');
  let db;
  t.after(async () => {
    if (db) db.close();
    server.kill();
    try {
      await closed;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const base = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    server.stderr.on('data', (chunk) => { stderr += chunk; });
    server.stdout.on('data', (chunk) => {
      stdout += chunk;
      const address = stdout.match(/http:\/\/localhost:(\d+)/);
      if (address) resolve('http://127.0.0.1:' + address[1]);
    });
    server.once('error', reject);
    server.once('close', (code) => reject(new Error(`Server exited (${code}): ${stderr}`)));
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

  const credentials = { username: 'undo_owner', password: 'temporary-123' };
  const owner = (await request('POST', '/api/register', null, credentials)).token;
  const otherSession = (await request('POST', '/api/login', null, credentials)).token;
  const otherUser = (await request('POST', '/api/register', null, { ...credentials, username: 'undo_other' })).token;
  const writeRoute = '/api/profile/posts';
  const restoreRoute = writeRoute + '/restore';
  const original = (await request('POST', writeRoute, owner, { content: '<tag> & original\r\nsecond line' })).post;
  const deleteRoute = `${writeRoute}/${original.id}`;
  const undoRoute = deleteRoute + '?undo=1';
  const wallRoute = `/api/profile/user/${original.user_id}/posts`;
  db = new Database(dbFile);
  const row = db.prepare('SELECT id, user_id, content, created_at FROM profile_posts WHERE id = ?');

  await request('DELETE', undoRoute, null, undefined, 401);
  await request('DELETE', undoRoute, otherUser, undefined, 404);
  assert.deepEqual(row.get(original.id), original);
  const { undo_token } = await request('DELETE', undoRoute, owner);
  assert.equal(typeof undo_token, 'string');
  assert.ok(undo_token.length > 0);
  assert.equal(row.get(original.id), undefined);
  assert.deepEqual((await request('GET', wallRoute, owner)).posts, []);
  await request('DELETE', undoRoute, owner, undefined, 404);

  await request('POST', restoreRoute, null, { undo_token }, 401);
  await request('POST', restoreRoute, otherUser, { undo_token }, 404);
  await request('POST', restoreRoute, otherSession, { undo_token }, 404);
  await request('POST', restoreRoute, owner, { undo_token: {} }, 400);
  assert.equal(row.get(original.id), undefined);

  const newer = (await request('POST', writeRoute, owner, { content: 'newer post' })).post;
  assert.ok(newer.id > original.id);
  // A conflicting row must not be overwritten, even if it appears outside the API.
  const conflicting = { ...original, content: 'conflict' };
  db.prepare('INSERT INTO profile_posts VALUES (@id, @user_id, @content, @created_at)').run(conflicting);
  await request('POST', restoreRoute, owner, { undo_token }, 409);
  assert.deepEqual(row.get(original.id), conflicting);
  db.prepare('DELETE FROM profile_posts WHERE id = ?').run(original.id);

  assert.deepEqual(await request('POST', restoreRoute, owner, { undo_token, user_id: newer.user_id + 1, content: 'must be ignored' }), { ok: true });
  assert.deepEqual(row.get(original.id), original);
  assert.deepEqual((await request('GET', wallRoute, owner)).posts, [newer, original]);
  assert.deepEqual(await request('DELETE', deleteRoute, owner), { ok: true });
  await request('POST', restoreRoute, owner, { undo_token }, 404);
  assert.equal(row.get(original.id), undefined);

  const pending = (await request('DELETE', `${writeRoute}/${newer.id}?undo=1`, owner)).undo_token;
  await request('POST', '/api/logout', owner);
  await request('POST', restoreRoute, owner, { undo_token: pending }, 401);
  await request('POST', restoreRoute, otherSession, { undo_token: pending }, 404);
  assert.equal(row.get(newer.id), undefined);
});
