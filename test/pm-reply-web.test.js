const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = process.env.TEST_WEB_ROOT || path.join(__dirname, '..', 'public');

function loadPage(script) {
  const elements = {
    'pm-log': {},
    'pm-input': { value: 'My reply', focus() { this.focused = true; } },
    'pm-reply-preview': { style: { display: 'none' } },
    'pm-reply-preview-text': {}
  };
  const context = vm.createContext({ window: {}, document: { getElementById: (id) => elements[id] } });
  for (const file of ['common.js', script]) {
    vm.runInContext(fs.readFileSync(path.join(root, 'js', file), 'utf8'), context, { filename: file });
  }
  return { context, elements };
}

test('PM reply link uses global chat markup and still previews, cancels and sends replies', () => {
  const { context: chat } = loadPage('chat.js');
  const { context: pm, elements } = loadPage('pm.js');
  const msg = { id: 7, from_user_id: 2, from_username: 'Sender', username: 'Sender', content: 'Hello <there>', created_at: '2026-11-28T12:00:00.000Z' };
  pm.pmMyId = 1;
  pm.pmFriendId = 2;
  pm.renderPmMessages([msg], true);
  const pmHtml = elements['pm-log'].innerHTML;
  const replyLink = /<a\b[^>]*class="chat-reply-btn"[^>]*>[^<]*<\/a>/;
  const chatLink = chat.renderMessageLine(msg).match(replyLink)[0];
  const pmLink = pmHtml.match(replyLink)[0];
  assert.equal(chatLink, '<a href="#" class="chat-reply-btn" onclick="startReply(7); return false;" title="Ответить">[↩]</a>');
  assert.equal(pmLink, chatLink.replace('startReply', 'startPmReply'));
  assert.match(pmHtml, /<\/span> <a[^>]*class="chat-reply-btn"[^>]*>\[↩\]<\/a> <span class="chat-text">/);

  const click = vm.runInContext('(function() { ' + pmLink.match(/onclick="([^"]+)"/)[1] + ' })', pm);
  assert.equal(click(), false);
  assert.equal(elements['pm-reply-preview'].style.display, 'block');
  assert.equal(elements['pm-reply-preview-text'].innerHTML, 'Ответ: Sender: Hello &lt;there&gt;');
  assert.equal(elements['pm-input'].focused, true);
  assert.equal(pm.clearPmReply(), false);
  assert.equal(pm.pmReplyingTo, null);
  assert.equal(elements['pm-reply-preview'].style.display, 'none');

  click();
  const requests = [];
  pm.apiRequest = (method, route, body, done) => {
    requests.push({ method, route, body: { ...body } });
    done({ ok: true });
  };
  assert.equal(pm.sendPmMessage(), false);
  assert.deepEqual(requests, [{ method: 'POST', route: '/api/pm', body: { to_user_id: 2, content: 'My reply', reply_to_id: 7 } }]);
  assert.equal(elements['pm-input'].value, '');
  assert.equal(elements['pm-reply-preview'].style.display, 'none');
});
