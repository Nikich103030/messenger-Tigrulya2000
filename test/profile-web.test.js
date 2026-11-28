const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(process.env.TEST_WEB_ROOT || path.join(__dirname, '..', 'public'));
const html = fs.readFileSync(path.join(root, 'profile.html'), 'utf8');
const about = 'Первая строка <тег>\r\nВторая & строка';
const post = { id: 7, user_id: 2, content: about, created_at: '2026-11-28T12:34:56.000Z' };
const firstAvatar = `/api/profile/avatar/${'a'.repeat(32)}`;
const nextAvatar = `/api/profile/avatar/${'b'.repeat(32)}`;

function init(search, { avatarUrl, modern = false, isSelf = false, isFriend = true, birthDate, online, lastSeen, lifecycle = 'legacy' } = {}) {
  const events = {};
  const window = { location: { search, href: '' } };
  if (lifecycle === 'modern') {
    window.onpagehide = null;
    window.addEventListener = (name, handler) => { events[name] = handler; };
  } else if (lifecycle === 'legacy') {
    window.attachEvent = (name, handler) => { events[name] = handler; };
  }
  const elements = {};
  for (const match of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    elements[match[1]] = { style: { display: match[0].includes('display:none') ? 'none' : '' } };
  }
  const context = vm.createContext({
    document: { getElementById: (id) => elements[id] },
    window
  });
  for (const file of ['common.js', 'profile.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'js', file), 'utf8'), context, { filename: file });
  }
  const requests = [];
  const uploads = [];
  if (modern) {
    elements['profile-avatar-file'].files = [];
    context.window.XMLHttpRequest = context.XMLHttpRequest = class {
      upload = {};
      headers = {};
      open(method, route, async) { Object.assign(this, { method, route, async }); }
      setRequestHeader(name, value) { this.headers[name] = value; }
      send(body) { this.body = body; uploads.push(this); }
    };
    context.getToken = () => 'test-token';
  }
  let themeLoaded = false;
  let notificationPolling = false;
  let posts = [post];
  const deleted = new Map();
  let nextUndo = 0;
  const pending = [];
  const deferred = new Set();
  let restoreError;
  context.loadUserTheme = (done) => { themeLoaded = true; done(); };
  context.startNotificationPolling = () => { notificationPolling = true; };
  context.apiRequest = (method, route, body, done) => {
    requests.push({ method, route, body });
    const callback = done;
    if (deferred.has(method + ' ' + route)) done = (...response) => pending.push(() => callback(...response));
    const profile = { id: 2, username: '<Владелец>', status: '<На связи>', about, is_friend: isFriend, is_self: isSelf, avatar_url: avatarUrl, birth_date: birthDate, online, last_seen_at: lastSeen };
    if (route === '/api/me' || isSelf || method === 'PUT') Object.assign(profile, { pin: '01234567', show_pin: false });
    if (method === 'PUT' && route === '/api/profile') return done({ ok: true, profile: { ...profile, ...body } });
    if (route === '/api/me' || route === '/api/profile/user/2') return done({ ok: true, profile });
    if (method === 'DELETE' && route === '/api/profile/avatar') return done({ ok: true });
    if (route === '/api/profile/user/2/posts') return done({ ok: true, posts });
    if (method === 'POST' && route === '/api/profile/posts') {
      posts = [{ ...post, id: 8, content: body.content }, ...posts];
      return done({ ok: true });
    }
    const deletion = route.match(/^\/api\/profile\/posts\/(\d+)\?undo=1$/);
    if (method === 'DELETE' && deletion) {
      const id = Number(deletion[1]);
      const original = posts.find((entry) => entry.id === id);
      if (!original) return done({ ok: false, error: 'Missing post' }, 404);
      const token = `undo-${id}-${++nextUndo}`;
      deleted.set(token, original);
      posts = posts.filter((entry) => entry.id !== id);
      return done({ ok: true, undo_token: token });
    }
    if (method === 'POST' && route === '/api/profile/posts/restore') {
      assert.deepEqual(Object.keys(body), ['undo_token']);
      if (restoreError) return done({ ok: false, error: restoreError.message }, restoreError.status);
      const original = deleted.get(body.undo_token);
      assert.ok(original);
      deleted.delete(body.undo_token);
      posts = [...posts, original].sort((a, b) => b.id - a.id);
      return done({ ok: true });
    }
    assert.fail(`${method} ${route}`);
  };
  context.initProfilePage();
  assert.equal(themeLoaded, true);
  assert.equal(notificationPolling, true);
  return { context, elements, requests, uploads, events, deferred, pending, setRestoreError: (error) => { restoreError = error; } };
}

test('profile by id is read-only and renders escaped multiline text and post dates', () => {
  const { context, elements, requests } = init('?id=2');
  assert.equal(elements['profile-summary'].style.display, 'block');
  assert.equal(elements['profile-editor'].style.display, 'none');
  assert.equal(elements['profile-edit-link'].style.display, 'none');
  assert.equal(elements['profile-pin-cell'].style.display, 'none');
  assert.equal(elements['profile-pin'].innerHTML, '');
  assert.equal(elements['post-editor'].style.display, 'none');
  assert.equal(elements['profile-view-username'].innerHTML, '&lt;Владелец&gt;');
  assert.equal(elements['profile-view-status'].innerHTML, '&lt;На связи&gt;');
  assert.equal(elements['profile-view-about'].innerHTML, 'Первая строка &lt;тег&gt;<br>Вторая &amp; строка');
  assert.equal(elements['profile-pm-link'].href, 'pm.html?id=2');
  assert.match(elements['profile-posts'].innerHTML, /28\.11\.2026 12:34 UTC/);
  assert.match(elements['profile-posts'].innerHTML, /&lt;тег&gt;<br>Вторая &amp; строка/);
  assert.doesNotMatch(elements['profile-posts'].innerHTML, /deleteProfilePost/);
  context.submitProfilePost();
  context.deleteProfilePost(7);
  context.undoProfilePostDelete();
  assert.equal(elements['post-undo'].style.display, 'none');
  assert.equal(elements['post-undo-button'].onclick, undefined);
  assert.deepEqual(requests.map(({ method }) => method), ['GET', 'GET', 'GET']);
});

test('own profile can publish and delete posts and refreshes the list', () => {
  const { context, elements, requests } = init('');
  assert.equal(elements['profile-summary'].style.display, 'block');
  assert.equal(elements['profile-editor'].style.display, 'none');
  assert.equal(elements['profile-pin'].innerHTML, '01234567');
  assert.equal(elements['profile-edit-link'].style.display, 'inline');
  assert.equal(elements['post-editor'].style.display, 'block');
  assert.match(elements['profile-posts'].innerHTML, /deleteProfilePost\(7\)/);
  elements['post-input'].value = '  Новый <пост>  ';
  elements['post-editor'].onsubmit();
  assert.equal(requests.find(({ method }) => method === 'POST').body.content, 'Новый <пост>');
  assert.match(elements['profile-posts'].innerHTML, /Новый &lt;пост&gt;/);
  context.deleteProfilePost(7);
  assert.doesNotMatch(elements['profile-posts'].innerHTML, /deleteProfilePost\(7\)/);
});

test('undo restores multiple original posts in reverse deletion order on a legacy profile page', () => {
  const { context, elements, requests } = init('?id=2', { isSelf: true });
  const undo = elements['post-undo-button'];
  elements['post-input'].value = 'Another post';
  elements['post-editor'].onsubmit();
  context.deleteProfilePost(7);
  context.deleteProfilePost(8);
  assert.equal(elements['post-undo'].style.display, 'block');
  assert.equal(undo.value, 'Отменить последнее удаление (2)');
  undo.onclick();
  assert.match(elements['profile-posts'].innerHTML, /Another post/);
  assert.doesNotMatch(elements['profile-posts'].innerHTML, /deleteProfilePost\(7\)/);
  assert.equal(undo.value, 'Отменить последнее удаление (1)');
  undo.onclick();
  assert.match(elements['profile-posts'].innerHTML, /28\.11\.2026 12:34 UTC/);
  assert.match(elements['profile-posts'].innerHTML, /&lt;тег&gt;<br>.*&amp;/);
  assert.match(elements['profile-posts'].innerHTML, /deleteProfilePost\(7\)/);
  assert.equal(elements['post-undo'].style.display, 'none');
  assert.deepEqual(requests.filter(({ route }) => route === '/api/profile/posts/restore').map(({ body }) => body.undo_token), ['undo-8-2', 'undo-7-1']);
});

test('undo prevents concurrent mutations and allows retry after a temporary failure', () => {
  const { context, elements, requests, deferred, pending, setRestoreError } = init('');
  const undo = elements['post-undo-button'];
  context.deleteProfilePost(7);
  setRestoreError({ message: 'Temporary <error>', status: 503 });
  deferred.add('POST /api/profile/posts/restore');
  undo.onclick();
  assert.equal(undo.disabled, true);
  const count = requests.length;
  undo.onclick();
  context.deleteProfilePost(7);
  assert.equal(requests.length, count);
  pending.shift()();
  assert.equal(elements['post-error'].innerHTML, 'Temporary &lt;error&gt;');
  assert.equal(undo.disabled, false);
  setRestoreError(null);
  deferred.clear();
  undo.onclick();
  assert.equal(elements['post-undo'].style.display, 'none');
});

test('back/forward cache clears undo state, refreshes posts, and ignores a late deletion', () => {
  const { context, elements, requests, events, deferred, pending } = init('', { lifecycle: 'modern' });
  elements['post-input'].value = 'Another post';
  elements['post-editor'].onsubmit();
  context.deleteProfilePost(7);
  events.pageshow({ persisted: false });
  assert.equal(elements['post-undo'].style.display, 'block');
  deferred.add('DELETE /api/profile/posts/8?undo=1');
  context.deleteProfilePost(8);
  events.pagehide({ persisted: true });
  assert.equal(elements['post-undo'].style.display, 'none');
  events.pageshow({ persisted: true });
  assert.doesNotMatch(elements['profile-posts'].innerHTML, /deleteProfilePost/);
  const count = requests.length;
  pending.shift()();
  elements['post-undo-button'].onclick();
  assert.equal(requests.length, count);
  assert.equal(elements['post-undo'].style.display, 'none');
  assert.equal(elements['post-submit'].disabled, false);
});

test('late restore cannot consume the undo token from a new visit', () => {
  const { context, elements, requests, events, deferred, pending } = init('', { lifecycle: 'modern' });
  const undo = elements['post-undo-button'];
  context.deleteProfilePost(7);
  deferred.add('POST /api/profile/posts/restore');
  undo.onclick();
  events.pagehide({ persisted: true });
  events.pageshow({ persisted: true });
  assert.match(elements['profile-posts'].innerHTML, /deleteProfilePost\(7\)/);
  context.deleteProfilePost(7);
  pending.shift()();
  assert.equal(undo.value, 'Отменить последнее удаление (1)');
  deferred.clear();
  undo.onclick();
  assert.equal(requests.findLast(({ route }) => route === '/api/profile/posts/restore').body.undo_token, 'undo-7-2');
  assert.equal(elements['post-undo'].style.display, 'none');
});

test('a post-list response from a prior visit cannot replace the current list', () => {
  const { context, elements, events, deferred, pending } = init('', { lifecycle: 'modern' });
  deferred.add('GET /api/profile/user/2/posts');
  context.deleteProfilePost(7);
  events.pagehide({ persisted: true });
  deferred.clear();
  events.pageshow({ persisted: true });
  elements['post-input'].value = 'New visit post';
  elements['post-editor'].onsubmit();
  pending.shift()();
  assert.match(elements['profile-posts'].innerHTML, /New visit post/);
  assert.equal(elements['post-undo'].style.display, 'none');
});

test('legacy unload clears undo state and a reload starts with no undo', () => {
  const { context, elements, events, pending, deferred } = init('');
  context.deleteProfilePost(7);
  assert.equal(elements['post-undo'].style.display, 'block');
  deferred.add('POST /api/profile/posts/restore');
  elements['post-undo-button'].onclick();
  events.onunload();
  pending.shift()();
  assert.equal(elements['post-undo'].style.display, 'none');
  assert.equal(init('').elements['post-undo'].style.display, 'none');
});

test('editing is opt-in and saving refreshes the profile card', () => {
  const { elements } = init('');
  assert.equal(elements['profile-editor'].style.display, 'none');
  assert.equal(elements['profile-edit-link'].onclick(), true);
  assert.equal(elements['profile-editor'].style.display, 'block');
  elements['profile-status'].value = 'Новый <статус>';
  assert.equal(elements['profile-view-birth'].innerHTML, '(не указан)');
  assert.equal(elements['profile-view-birth-row'].style.display, 'block');
  elements['profile-birth-date'].value = '26.11.2000';
  elements['profile-about'].value = 'Новое\nописание';
  elements['profile-form'].onsubmit();
  assert.equal(elements['profile-view-status'].innerHTML, 'Новый &lt;статус&gt;');
  assert.equal(elements['profile-view-about'].innerHTML, 'Новое<br>описание');
  assert.equal(elements['profile-view-birth'].innerHTML, '26 ноября 2000');
  elements['profile-birth-date'].value = '';
  elements['profile-form'].onsubmit();
  assert.equal(elements['profile-view-birth'].innerHTML, '(не указан)');
  assert.equal(elements['profile-view-birth-row'].style.display, 'block');
  assert.equal(elements['profile-edit-link'].onclick(), false);
  assert.equal(elements['profile-editor'].style.display, 'none');
  assert.match(html, /id="profile-avatar-note"[^>]*>\?<\/div>/);
});

test('a legacy date without a year is preserved until the owner completes or clears it', () => {
  const { elements, requests } = init('', { birthDate: '26.11' });
  assert.equal(elements['profile-view-birth'].innerHTML, '(не указан)');
  assert.equal(elements['profile-birth-date'].value, '26.11');
  elements['profile-form'].onsubmit();
  assert.equal(Object.hasOwn(requests.find(({ method }) => method === 'PUT').body, 'birth_date'), false);
  assert.equal(elements['profile-birth-date'].value, '26.11');
  elements['profile-birth-date'].value = '26.11.2000';
  elements['profile-form'].onsubmit();
  assert.equal(elements['profile-view-birth'].innerHTML, '26 ноября 2000');
});

test('last seen uses local calendar dates, including yesterday across a year boundary', () => {
  const { context } = init('?id=2');
  const now = new Date(2026, 10, 28, 17);
  assert.equal(context.formatProfileLastSeen(new Date(2026, 10, 28, 14, 15).toISOString(), now), 'Был в 14:15');
  assert.equal(context.formatProfileLastSeen(new Date(2026, 10, 27, 21, 45).toISOString(), now), 'Был вчера в 21:45');
  assert.equal(context.formatProfileLastSeen(new Date(2026, 10, 26, 8, 39).toISOString(), now), 'Был 26 нояб. в 08:39');
  assert.equal(context.formatProfileLastSeen(new Date(2025, 11, 31, 21, 45).toISOString(), new Date(2026, 0, 1, 12)), 'Был вчера в 21:45');
  assert.equal(context.formatProfileLastSeen(new Date(2025, 10, 26, 8, 39).toISOString(), now), 'Был 26 нояб. 2025 в 08:39');
  assert.equal(context.formatProfileLastSeen('', now), '');
});

test('birthday and presence appear for friends but not for other viewers', () => {
  const friend = init('?id=2', { birthDate: '29.02.2000', online: true }).elements;
  assert.equal(friend['profile-view-birth'].innerHTML, '29 февраля 2000');
  const friendWithoutDate = init('?id=2').elements;
  assert.equal(friendWithoutDate['profile-view-birth'].innerHTML, '(не указан)');
  assert.equal(friendWithoutDate['profile-view-birth-row'].style.display, 'block');
  assert.equal(friend['profile-view-last-seen'].innerHTML, 'В сети');
  const other = init('?id=2', { isFriend: false, birthDate: '29.02', online: true }).elements;
  assert.equal(other['profile-view-birth-row'].style.display, 'none');
  assert.equal(other['profile-view-last-seen'].style.display, 'none');
});

test('public avatars render as plain images even without File API; strangers cannot change them', () => {
  const { context, elements, requests } = init('?id=2', { avatarUrl: firstAvatar });
  assert.match(elements['profile-avatar-image'].innerHTML, new RegExp(`<img src="${firstAvatar}"`));
  assert.equal(elements['profile-avatar-editor'].style.display, 'none');
  context.uploadProfileAvatar();
  context.deleteProfileAvatar();
  assert.deepEqual(requests.map(({ method }) => method), ['GET', 'GET', 'GET']);
});

test('own profile by id allows deletion on legacy browsers and shows the upload fallback', () => {
  const { elements, requests } = init('?id=2', { avatarUrl: firstAvatar, isSelf: true });
  assert.equal(elements['profile-avatar-editor'].style.display, 'block');
  assert.equal(elements['profile-avatar-upload'].style.display, 'none');
  assert.equal(elements['profile-avatar-legacy'].style.display, 'block');
  elements['profile-avatar-delete'].onclick();
  assert.deepEqual(requests.at(-1), { method: 'DELETE', route: '/api/profile/avatar', body: null });
  assert.equal(elements['profile-avatar-image'].innerHTML, '');
  assert.equal(elements['profile-avatar-note'].style.display, 'block');
  assert.equal(elements['profile-avatar-delete'].disabled, true);
});

test('avatar replacement sends a raw file, prevents overlap and updates the image', () => {
  const { elements, requests, uploads } = init('', { avatarUrl: firstAvatar, modern: true });
  const input = elements['profile-avatar-file'];
  const save = elements['profile-avatar-save'];
  const remove = elements['profile-avatar-delete'];
  assert.equal(elements['profile-avatar-upload'].style.display, 'block');
  assert.equal(save.value, 'Заменить аватар');
  const file = { name: 'avatar.png', size: 2 * 1024 * 1024, type: 'image/png' };
  input.files = [{ ...file, size: file.size + 1 }];
  save.onclick();
  assert.match(elements['profile-avatar-error'].innerHTML, /2 МиБ/);
  input.files = [{ ...file, type: 'image/gif' }];
  save.onclick();
  assert.match(elements['profile-avatar-error'].innerHTML, /JPEG или PNG/);
  assert.equal(uploads.length, 0);

  input.files = [file];
  save.onclick();
  const [xhr] = uploads;
  assert.equal(xhr.method, 'PUT');
  assert.equal(xhr.route, '/api/profile/avatar');
  assert.equal(xhr.async, true);
  assert.deepEqual(xhr.headers, { 'Content-Type': 'image/png', 'X-Session-Token': 'test-token' });
  assert.equal(xhr.body, file);
  assert.equal(save.disabled, true);
  assert.equal(remove.disabled, true);
  save.onclick();
  remove.onclick();
  assert.equal(uploads.length, 1);
  assert.equal(requests.some(({ method }) => method === 'DELETE'), false);

  xhr.status = 200;
  xhr.responseText = JSON.stringify({ ok: true, avatar_url: nextAvatar });
  xhr.onload();
  assert.match(elements['profile-avatar-image'].innerHTML, new RegExp(`<img src="${nextAvatar}"`));
  assert.equal(input.value, '');
  assert.equal(save.disabled, false);
  assert.equal(remove.disabled, false);
});

test('only exact relative avatar URLs are rendered; failed uploads preserve the current avatar', () => {
  const invalid = init('?id=2', { avatarUrl: `https://example.org${firstAvatar}` });
  assert.equal(invalid.elements['profile-avatar-image'].innerHTML, '');
  assert.equal(invalid.elements['profile-avatar-note'].style.display, 'block');

  const { elements, uploads } = init('', { avatarUrl: firstAvatar, modern: true });
  elements['profile-avatar-file'].files = [{ name: 'avatar.jpg', size: 123, type: '' }];
  elements['profile-avatar-save'].onclick();
  const [xhr] = uploads;
  assert.equal(xhr.headers['Content-Type'], 'image/jpeg');
  xhr.status = 400;
  xhr.responseText = JSON.stringify({ ok: false, error: 'Ошибка <файла>' });
  xhr.onload();
  assert.equal(elements['profile-avatar-error'].innerHTML, 'Ошибка &lt;файла&gt;');
  assert.match(elements['profile-avatar-image'].innerHTML, new RegExp(`<img src="${firstAvatar}"`));
  assert.equal(elements['profile-avatar-save'].disabled, false);
});
