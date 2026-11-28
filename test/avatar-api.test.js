const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const sharp = require('sharp');

const avatarRoute = '/api/profile/avatar';
const avatarPattern = /^\/api\/profile\/avatar\/[a-f0-9]{32}$/;

test('profile avatars are normalized, stored and revoked over HTTP', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tigrulya-avatar-'));
  const dbFile = path.join(dir, 'chat.db');
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: '0', DB_FILE: dbFile },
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

  async function request(method, route, { token, body, type, status = 200 } = {}) {
    const response = await fetch(base + route, {
      method,
      headers: { ...(token && { 'X-Session-Token': token }), ...(type && { 'Content-Type': type }) },
      body,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(response.status, status, `${method} ${route}`);
    return response;
  }

  async function register(username) {
    const response = await request('POST', '/api/register', {
      type: 'application/json', body: JSON.stringify({ username, password: 'temporary-123' })
    });
    return (await response.json()).token;
  }

  async function profile(token, route = '/api/profile') {
    return (await (await request('GET', route, { token })).json()).profile;
  }

  async function upload(token, body, type, status = 200) {
    return (await request('PUT', avatarRoute, { token, body, type, status })).json();
  }

  const owner = await register('avatar_owner');
  const viewer = await register('avatar_viewer');
  const initial = await profile(owner);
  const ownerProfile = `/api/profile/user/${initial.id}`;
  assert.equal(initial.avatar_url, '');
  assert.equal((await profile(viewer, ownerProfile)).avatar_url, '');

  // Only the green middle square should survive the central crop.
  const pixels = Buffer.alloc(192 * 64 * 3);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 192; x++) pixels[(y * 192 + x) * 3 + Math.floor(x / 64)] = 255;
  }
  const png = await sharp(pixels, { raw: { width: 192, height: 64, channels: 3 } })
    .withExif({ IFD0: { Artist: 'private name' } }).png().toBuffer();
  assert.ok((await sharp(png).metadata()).exif);
  assert.equal((await upload(null, png, 'image/png', 401)).ok, false);
  await request('DELETE', avatarRoute, { status: 401 });
  const first = await upload(owner, png, 'image/png');
  assert.deepEqual(first, { ok: true, avatar_url: first.avatar_url });
  assert.match(first.avatar_url, avatarPattern);
  assert.equal((await profile(owner)).avatar_url, first.avatar_url);
  assert.equal((await profile(viewer, ownerProfile)).avatar_url, first.avatar_url);
  assert.equal((await profile(viewer)).avatar_url, '');

  const image = await request('GET', first.avatar_url);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.match(image.headers.get('cache-control'), /no-store/);
  const jpeg = Buffer.from(await image.arrayBuffer());
  assert.ok(jpeg.length <= 32 * 1024);
  const { format, width, height, exif, icc, iptc, xmp } = await sharp(jpeg).metadata();
  assert.deepEqual({ format, width, height }, { format: 'jpeg', width: 128, height: 128 });
  assert.equal(exif || icc || iptc || xmp, undefined);
  const cropped = await sharp(jpeg).raw().toBuffer();
  for (const x of [5, 64, 122]) {
    const offset = (64 * 128 + x) * 3;
    assert.ok(cropped[offset] < 20 && cropped[offset + 1] > 230 && cropped[offset + 2] < 20);
  }

  const large = await sharp({ create: { width: 4000, height: 3001, channels: 3, background: '#fff' } }).png().toBuffer();
  const webp = await sharp(png).webp().toBuffer();
  for (const invalid of [Buffer.from('not an image'), png.subarray(0, png.length - 20), webp, large]) {
    assert.equal((await upload(owner, invalid, 'image/png', 400)).ok, false);
  }
  assert.equal((await upload(owner, Buffer.alloc(2 * 1024 * 1024 + 1), 'image/png', 413)).ok, false);
  assert.equal((await profile(owner)).avatar_url, first.avatar_url);
  await request('GET', first.avatar_url + '/', { status: 404 });

  const second = await upload(owner, jpeg, 'application/octet-stream');
  assert.match(second.avatar_url, avatarPattern);
  assert.notEqual(second.avatar_url, first.avatar_url);
  await request('GET', first.avatar_url, { status: 404 });
  assert.equal((await profile(viewer, ownerProfile)).avatar_url, second.avatar_url);

  const db = new Database(dbFile, { readonly: true });
  try {
    const rows = db.prepare('SELECT user_id, token, typeof(jpeg) AS type, jpeg FROM profile_avatars').all();
    const stored = await request('GET', second.avatar_url);
    assert.deepEqual(rows, [{ user_id: initial.id, token: second.avatar_url.split('/').pop(),
      type: 'blob', jpeg: Buffer.from(await stored.arrayBuffer()) }]);
    assert.deepEqual(await (await request('DELETE', avatarRoute, { token: viewer })).json(), { ok: true });
    await request('GET', second.avatar_url);
    assert.deepEqual(await (await request('DELETE', avatarRoute, { token: owner })).json(), { ok: true });
    await request('GET', second.avatar_url, { status: 404 });
    assert.equal((await profile(owner)).avatar_url, '');
    assert.equal((await profile(viewer, ownerProfile)).avatar_url, '');
    assert.equal(db.prepare('SELECT count(*) AS count FROM profile_avatars').get().count, 0);
  } finally {
    db.close();
  }
});
