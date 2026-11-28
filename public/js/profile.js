var profilePostsUserId = 0;
var profileCanEdit = false;
var profilePostBusy = false;
var profilePostUndos = [];
var profileVisit = 0;
var profileVisitActive = false;
var profileVisitEventsBound = false;
var profileAvatarUrl = '';
var profileAvatarCanEdit = false;
var profileAvatarCanUpload = false;
var profileAvatarBusy = false;

function endProfileVisit() {
  profileVisit += 1;
  profileVisitActive = false;
  profilePostUndos = [];
  setProfilePostBusy(false);
  showError($('post-error'), '');
}

function resumeProfileVisit(event) {
  if (!event || !event.persisted) return;
  endProfileVisit();
  if (!profilePostsUserId) {
    initProfilePage();
    return;
  }
  profileVisitActive = true;
  setProfilePostBusy(true);
  loadProfilePosts(function() { setProfilePostBusy(false); });
}

function initProfilePage() {
  if (!profileVisitEventsBound) {
    profileVisitEventsBound = true;
    // An unload listener can prevent the page from entering the back/forward cache.
    if (window.addEventListener && 'onpagehide' in window) {
      window.addEventListener('pagehide', endProfileVisit, false);
      window.addEventListener('pageshow', resumeProfileVisit, false);
    } else if (window.attachEvent) {
      window.attachEvent('onunload', endProfileVisit);
    } else if (window.addEventListener) {
      window.addEventListener('unload', endProfileVisit, false);
    } else {
      window.onunload = endProfileVisit;
    }
  }
  profileVisitActive = true;
  var visit = profileVisit;
  var viewId;
  try {
    viewId = getQueryParam('id');
  } catch (e) {
    viewId = 'invalid';
  }
  requireAuth(function(profile) {
    if (!profileVisitActive || visit !== profileVisit) return;
    bindLogoutBtn('logout-btn');
    startNotificationPolling();
    if (viewId) {
      $('profile-title').innerHTML = 'Профиль пользователя';
      $('profile-subtitle').innerHTML = 'Страница пользователя';
      loadPublicProfile(viewId);
      return;
    }
    showProfileCard(profile, true);
  });
}

function loadPublicProfile(userId) {
  if (!/^[1-9][0-9]*$/.test(userId)) {
    showError($('error-box'), 'Неверный ID пользователя.');
    return;
  }
  requestForProfileVisit('GET', '/api/profile/user/' + userId, null, function(res) {
    if (!res || !res.ok || !res.profile) {
      showError($('error-box'), escapeHtml((res && res.error) || 'Не удалось загрузить профиль.'));
      return;
    }
    showProfileCard(res.profile, res.profile.is_self === true);
  });
}

var profileMonths = ['янв.', 'февр.', 'марта', 'апр.', 'мая', 'июня', 'июля', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];

function formatProfileLastSeen(value, now) {
  var m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/);
  if (!m) return '';
  var seen = new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  var day = new Date(seen.getFullYear(), seen.getMonth(), seen.getDate()).getTime();
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  var yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  var time = pad2(seen.getHours()) + ':' + pad2(seen.getMinutes());
  if (day === today) return 'Был в ' + time;
  if (day === yesterday) return 'Был вчера в ' + time;
  return 'Был ' + seen.getDate() + ' ' + profileMonths[seen.getMonth()] +
    (seen.getFullYear() === now.getFullYear() ? '' : ' ' + seen.getFullYear()) + ' в ' + time;
}

function fullProfileBirthDate(value) {
  return typeof value === 'string' && value.length === 10 && /^\d{2}\.\d{2}\.\d{4}$/.test(value) ? value : '';
}

function renderProfileSummary(profile, own) {
  $('profile-view-username').innerHTML = escapeHtml(profile.username);
  var presence = '';
  if (profile.is_self || profile.is_friend) {
    presence = profile.online ? 'В сети' : formatProfileLastSeen(profile.last_seen_at, new Date());
  }
  $('profile-view-last-seen').innerHTML = escapeHtml(presence);
  $('profile-view-last-seen').style.display = presence ? 'block' : 'none';
  var canSeeBirth = own || profile.is_friend;
  var birth = fullProfileBirthDate(profile.birth_date).split('.');
  var monthNames = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  var month = monthNames[Number(birth[1]) - 1];
  var birthText = month ? Number(birth[0]) + ' ' + month + ' ' + birth[2] : '(не указан)';
  $('profile-view-birth').innerHTML = canSeeBirth ? escapeHtml(birthText) : '';
  $('profile-view-birth-row').style.display = canSeeBirth ? 'block' : 'none';
  $('profile-view-status').innerHTML = escapeHtml(profile.status || 'Не указан');
  $('profile-view-about').innerHTML = profileMultiline(profile.about || 'Пользователь пока ничего не написал.');
  var showPin = own || !!profile.pin;
  $('profile-pin').innerHTML = showPin ? escapeHtml(profile.pin || '--------') : '';
  $('profile-pin-cell').style.display = showPin ? '' : 'none';
}

function showProfileCard(profile, own) {
  renderProfileSummary(profile, own);
  $('profile-summary').style.display = 'block';
  initProfileAvatar(profile.avatar_url, own);
  initProfilePosts(profile.id, own);
  if (own) {
    $('profile-title').innerHTML = 'Мой профиль';
    $('profile-card-actions').style.display = 'block';
    var edit = $('profile-edit-link');
    edit.style.display = 'inline';
    bindClick(edit, function() {
      var open = $('profile-editor').style.display === 'none';
      $('profile-editor').style.display = open ? 'block' : 'none';
      edit.innerHTML = open ? 'Скрыть редактирование' : 'Редактировать профиль';
      return open;
    });
    fillProfileForm(profile);
    bindProfileForm();
  } else if (profile.is_friend && /^[1-9][0-9]*$/.test(profile.id)) {
    var link = $('profile-pm-link');
    link.href = 'pm.html?id=' + profile.id;
    link.style.display = 'inline';
    $('profile-card-actions').style.display = 'block';
  }
}

function isProfileAvatarUrl(url) {
  return typeof url === 'string' && /^\/api\/profile\/avatar\/[0-9a-f]{32}$/.test(url);
}

function renderProfileAvatar(url) {
  profileAvatarUrl = isProfileAvatarUrl(url) ? url : '';
  $('profile-avatar-image').innerHTML = profileAvatarUrl
    ? '<img src="' + profileAvatarUrl + '" width="128" height="128" alt="Аватар">'
    : '';
  $('profile-avatar-image').style.display = profileAvatarUrl ? 'block' : 'none';
  $('profile-avatar-note').style.display = profileAvatarUrl ? 'none' : 'block';
  $('profile-avatar-save').value = profileAvatarUrl ? 'Заменить аватар' : 'Загрузить аватар';
  $('profile-avatar-delete').disabled = profileAvatarBusy || !profileAvatarUrl;
}

function initProfileAvatar(url, canEdit) {
  profileAvatarCanEdit = canEdit;
  renderProfileAvatar(url);
  $('profile-avatar').style.display = 'block';
  if (!canEdit) return;

  var input = $('profile-avatar-file');
  try {
    profileAvatarCanUpload = !!window.XMLHttpRequest && 'files' in input &&
      'upload' in new XMLHttpRequest();
  } catch (e) {
    profileAvatarCanUpload = false;
  }
  $('profile-avatar-editor').style.display = 'block';
  if (profileAvatarCanUpload) {
    $('profile-avatar-upload').style.display = 'block';
    bindClick($('profile-avatar-save'), uploadProfileAvatar);
  } else {
    $('profile-avatar-legacy').style.display = 'block';
  }
  bindClick($('profile-avatar-delete'), deleteProfileAvatar);
}

function setProfileAvatarBusy(busy) {
  profileAvatarBusy = busy;
  $('profile-avatar-file').disabled = busy;
  $('profile-avatar-save').disabled = busy;
  $('profile-avatar-delete').disabled = busy || !profileAvatarUrl;
}

function uploadProfileAvatar() {
  if (!profileAvatarCanEdit || !profileAvatarCanUpload || profileAvatarBusy) return;
  var input = $('profile-avatar-file');
  var file = input.files && input.files[0];
  var error = $('profile-avatar-error');
  var ok = $('profile-avatar-ok');
  showError(error, '');
  showError(ok, '');
  if (!file) {
    showError(error, 'Выберите файл аватара.');
    return;
  }
  if (!file.size || file.size > 2 * 1024 * 1024) {
    showError(error, 'Файл должен быть непустым и не больше 2 МиБ.');
    return;
  }
  var type = (file.type || '').toLowerCase();
  if (!type) {
    if (/\.jpe?g$/i.test(file.name)) type = 'image/jpeg';
    if (/\.png$/i.test(file.name)) type = 'image/png';
  }
  if (type !== 'image/jpeg' && type !== 'image/png') {
    showError(error, 'Выберите изображение JPEG или PNG.');
    return;
  }
  var token = getToken();
  if (!token) {
    showError(error, 'Войдите снова, чтобы загрузить аватар.');
    return;
  }

  setProfileAvatarBusy(true);
  var xhr;
  function uploadFailed() {
    setProfileAvatarBusy(false);
    showError(error, 'Не удалось загрузить аватар. Проверьте соединение и попробуйте снова.');
  }
  try {
    xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/profile/avatar', true);
    xhr.setRequestHeader('Content-Type', type);
    xhr.setRequestHeader('X-Session-Token', token);
    xhr.onload = function() {
      var res;
      try {
        res = parseJSON(xhr.responseText);
      } catch (e) {
        res = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && res && res.ok && isProfileAvatarUrl(res.avatar_url)) {
        renderProfileAvatar(res.avatar_url);
        input.value = '';
        showError(ok, 'Аватар сохранён.');
      } else {
        showError(error, escapeHtml((res && res.error) || 'Не удалось загрузить аватар.'));
      }
      setProfileAvatarBusy(false);
    };
    xhr.onerror = xhr.onabort = xhr.ontimeout = uploadFailed;
    xhr.timeout = 60000;
    xhr.send(file);
  } catch (e) {
    uploadFailed();
  }
}

function deleteProfileAvatar() {
  if (!profileAvatarCanEdit || !profileAvatarUrl || profileAvatarBusy) return;
  var error = $('profile-avatar-error');
  var ok = $('profile-avatar-ok');
  showError(error, '');
  showError(ok, '');
  setProfileAvatarBusy(true);
  function finishDelete(res) {
    if (res && res.ok) {
      renderProfileAvatar('');
      showError(ok, 'Аватар удалён.');
    } else {
      showError(error, escapeHtml((res && res.error) || 'Не удалось удалить аватар.'));
    }
    setProfileAvatarBusy(false);
  }
  try {
    apiRequest('DELETE', '/api/profile/avatar', null, finishDelete);
  } catch (e) {
    finishDelete(null);
  }
}

function profileMultiline(value) {
  return escapeHtml(value).replace(/\r\n|\r|\n/g, '<br>');
}

function initProfilePosts(userId, canEdit) {
  profilePostsUserId = userId;
  profileCanEdit = canEdit;
  $('profile-posts-panel').style.display = 'block';
  $('post-editor').style.display = canEdit ? 'block' : 'none';
  if (canEdit) {
    bindSubmit($('post-editor'), submitProfilePost);
    bindClick($('post-undo-button'), undoProfilePostDelete);
  }
  setProfilePostBusy(true);
  loadProfilePosts(function() { setProfilePostBusy(false); });
}

function requestForProfileVisit(method, url, body, done) {
  var visit = profileVisit;
  apiRequest(method, url, body, function(res, status) {
    if (!profileVisitActive || visit !== profileVisit) return;
    done(res, status);
  });
}

function loadProfilePosts(done) {
  requestForProfileVisit('GET', '/api/profile/user/' + profilePostsUserId + '/posts', null, function(res) {
    if (res && res.ok && res.posts) {
      renderProfilePosts(res.posts);
    } else {
      $('profile-posts').innerHTML = '';
      showError($('post-error'), escapeHtml((res && res.error) || 'Не удалось загрузить посты.'));
    }
    if (done) done();
  });
}

function renderProfilePosts(posts) {
  var box = $('profile-posts');
  if (!posts.length) {
    box.innerHTML = '<p class="empty-note">Постов пока нет.</p>';
    return;
  }
  var html = '';
  var i;
  for (i = 0; i < posts.length; i++) {
    var post = posts[i];
    html += '<div class="profile-post">';
    html += '<div class="profile-post-date">' + escapeHtml(formatPostDate(post.created_at)) + '</div>';
    html += '<div class="profile-post-text">' + profileMultiline(post.content) + '</div>';
    if (profileCanEdit && post.user_id === profilePostsUserId && /^[1-9][0-9]*$/.test(post.id)) {
      html += '<input type="button" class="btn profile-post-delete" value="Удалить" onclick="deleteProfilePost(' + post.id + ');">';
    }
    html += '</div>';
  }
  box.innerHTML = html;
}

function formatPostDate(value) {
  var match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z$/);
  return match ? match[3] + '.' + match[2] + '.' + match[1] + ' ' + match[4] + ' UTC' : value || '';
}

function setProfilePostBusy(busy) {
  profilePostBusy = busy;
  $('post-submit').disabled = busy;
  renderProfilePostUndo();
}

function renderProfilePostUndo() {
  var count = profilePostUndos.length;
  var available = profileVisitActive && profileCanEdit && count > 0;
  var button = $('post-undo-button');
  $('post-undo').style.display = available ? 'block' : 'none';
  button.disabled = !available || profilePostBusy;
  button.value = 'Отменить последнее удаление' + (available ? ' (' + count + ')' : '');
}

function submitProfilePost() {
  if (!profileVisitActive || !profileCanEdit || profilePostBusy) return false;
  var input = $('post-input');
  var error = $('post-error');
  var content = trim(input.value);
  showError(error, '');
  if (!content || content.length > 1000) {
    showError(error, !content ? 'Введите текст поста.' : 'Максимум 1000 символов.');
    return false;
  }
  setProfilePostBusy(true);
  requestForProfileVisit('POST', '/api/profile/posts', { content: content }, function(res) {
    if (!res || !res.ok) {
      showError(error, escapeHtml((res && res.error) || 'Не удалось опубликовать пост.'));
      setProfilePostBusy(false);
      return;
    }
    if (trim(input.value) === content) input.value = '';
    loadProfilePosts(function() { setProfilePostBusy(false); });
  });
  return false;
}

function deleteProfilePost(postId) {
  if (!profileVisitActive || !profileCanEdit || profilePostBusy || !/^[1-9][0-9]*$/.test(postId)) return;
  var error = $('post-error');
  showError(error, '');
  setProfilePostBusy(true);
  requestForProfileVisit('DELETE', '/api/profile/posts/' + postId + '?undo=1', null, function(res) {
    if (!res || !res.ok) {
      showError(error, escapeHtml((res && res.error) || 'Не удалось удалить пост.'));
      setProfilePostBusy(false);
      return;
    }
    if (typeof res.undo_token === 'string' && res.undo_token) profilePostUndos.push(res.undo_token);
    loadProfilePosts(function() { setProfilePostBusy(false); });
  });
}

function undoProfilePostDelete() {
  if (!profileVisitActive || !profileCanEdit || profilePostBusy || !profilePostUndos.length) return;
  var error = $('post-error');
  var token = profilePostUndos[profilePostUndos.length - 1];
  showError(error, '');
  setProfilePostBusy(true);
  requestForProfileVisit('POST', '/api/profile/posts/restore', { undo_token: token }, function(res, status) {
    if (!res || !res.ok) {
      if (status === 404 || status === 409) profilePostUndos.pop();
      showError(error, escapeHtml((res && res.error) || 'Не удалось восстановить пост.'));
      setProfilePostBusy(false);
      return;
    }
    profilePostUndos.pop();
    loadProfilePosts(function() { setProfilePostBusy(false); });
  });
}

var legacyProfileBirthDate = '';

function fillProfileForm(profile) {
  var statusEl = $('profile-status');
  var aboutEl = $('profile-about');
  var birth = profile.birth_date || '';
  legacyProfileBirthDate = birth.length === 5 && /^\d{2}\.\d{2}$/.test(birth) ? birth : '';
  $('profile-birth-date').value = fullProfileBirthDate(birth) || legacyProfileBirthDate;
  $('profile-show-pin').checked = profile.show_pin === true;
  if (statusEl) {
    statusEl.value = profile.status || '';
  }
  if (aboutEl) {
    aboutEl.value = profile.about || '';
  }
}

function bindProfileForm() {
  bindSubmit($('profile-form'), function() {
    var statusEl = $('profile-status');
    var aboutEl = $('profile-about');
    var errorBox = $('error-box');
    var okBox = $('ok-box');

    showError(errorBox, '');
    showError(okBox, '');

    var birth = $('profile-birth-date').value;
    var body = {
      status: statusEl ? statusEl.value : '',
      about: aboutEl ? aboutEl.value : '',
      show_pin: $('profile-show-pin').checked
    };
    if (!legacyProfileBirthDate || birth !== legacyProfileBirthDate) body.birth_date = birth;

    apiRequest(
      'PUT',
      '/api/profile',
      body,
      function(res) {
        if (res && res.ok) {
          if (okBox) {
            okBox.style.display = 'block';
            okBox.innerHTML = 'Профиль сохранён!';
          }
          if (res.profile) {
            fillProfileForm(res.profile);
            renderProfileSummary(res.profile, true);
          }
        } else {
          showError(errorBox, escapeHtml((res && res.error) || 'Ошибка сохранения.'));
        }
      }
    );

    return false;
  });
}

function bindLogoutBtn(id) {
  bindClick($(id), function() {
    doLogout();
    return false;
  });
}
