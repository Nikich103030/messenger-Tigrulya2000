const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const serverFile = path.resolve(process.env.TEST_SERVER_FILE || path.join(__dirname, '..', 'server.js'));

test('profile posts over HTTP use the authenticated owner and a temporary SQLite database', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tigrulya-profile-'));
  const server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: '0', DB_FILE: path.join(dir, 'chat.db') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(server, 'close');
  t.after(async () => {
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

  const owner = (await request('POST', '/api/register', null, { username: 'profile_owner', password: 'temporary-123' })).token;
  const viewer = (await request('POST', '/api/register', null, { username: 'profile_viewer', password: 'temporary-123' })).token;
  const ownerId = (await request('GET', '/api/me', owner)).profile.id;
  const viewerId = (await request('GET', '/api/me', viewer)).profile.id;
  const profileRoute = `/api/profile/user/${ownerId}`;
  const postsRoute = profileRoute + '/posts';
  const writeRoute = '/api/profile/posts';
  const about = 'О себе < & >\nВторая строка';

  await request('PUT', '/api/profile', owner, { status: 'На связи', about });
  await request('GET', profileRoute, null, undefined, 401);
  await request('GET', postsRoute, null, undefined, 401);
  await request('POST', writeRoute, null, { content: 'no session' }, 401);
  const publicProfile = (await request('GET', profileRoute, viewer)).profile;
  assert.equal(publicProfile.id, ownerId);
  assert.equal(publicProfile.about, about);
  assert.equal(publicProfile.status, 'На связи');
  assert.equal(Object.hasOwn(publicProfile, 'pin'), false);
  assert.deepEqual(await request('GET', postsRoute, viewer), { ok: true, posts: [] });
  await request('GET', '/api/profile/user/99999/posts', viewer, undefined, 404);
  await request('GET', `/api/profile/user/${ownerId}x`, viewer, undefined, 404);
  await request('GET', `/api/profile/user/${ownerId}x/posts`, viewer, undefined, 404);

  for (const content of [' \n\t ', 42, 'a'.repeat(1001)]) {
    await request('POST', writeRoute, owner, { content }, 400);
  }
  const content = '<tag> & текст\r\nВторая строка';
  const first = (await request('POST', writeRoute, owner, { user_id: viewerId, content: ` \t${content}\n ` })).post;
  assert.equal(first.user_id, ownerId);
  assert.equal(first.content, content);
  assert.ok(Number.isSafeInteger(first.id));
  assert.equal(new Date(first.created_at).toISOString(), first.created_at);
  const second = (await request('POST', writeRoute, owner, { content: 'Второй пост' })).post;
  assert.deepEqual(await request('GET', postsRoute, viewer), { ok: true, posts: [second, first] });
  assert.deepEqual(await request('GET', `/api/profile/user/${viewerId}/posts`, viewer), { ok: true, posts: [] });

  const deleteRoute = `${writeRoute}/${first.id}`;
  await request('DELETE', deleteRoute, null, undefined, 401);
  await request('DELETE', deleteRoute + 'x', owner, undefined, 400);
  await request('DELETE', deleteRoute, viewer, undefined, 404);
  assert.deepEqual((await request('GET', postsRoute, viewer)).posts, [second, first]);
  assert.deepEqual(await request('DELETE', deleteRoute, owner), { ok: true });
  await request('DELETE', deleteRoute, owner, undefined, 404);
  assert.deepEqual((await request('GET', postsRoute, viewer)).posts, [second]);
});
