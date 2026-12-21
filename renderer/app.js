'use strict';

const $ = (id) => document.getElementById(id);
const show = (el, on) => el && el.classList.toggle('hidden', !on);
const escHtml = (s) => String(s || '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

function fmtBytes(n) {
  if (!n || n <= 0) return '0 Б';
  const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return (n / 1024 ** i).toFixed(i === 0 ? 0 : i >= 3 ? 2 : 1).replace('.', ',') + ' ' + u[i];
}

function fmtSpeed(bps) {
  if (!bps || bps < 1024) return '';
  const mb = bps / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1).replace('.', ',')} МБ/с` : `${Math.round(bps / 1024)} КБ/с`;
}

function fmtEta(sec) {
  if (!sec || sec <= 0 || !Number.isFinite(sec)) return '';
  if (sec < 60) return `~${sec} с`;
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return `~${m} мин${s > 0 && m < 5 ? ' ' + s + ' с' : ''}`;
  const h = Math.floor(m / 60);
  return `~${h} ч ${m % 60} мин`;
}

function fmtRelTime(ts) {
  if (!ts) return 'никогда';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return 'только что';
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return new Date(ts).toLocaleDateString('ru-RU');
}

function aplicarTemaDOM(t) {
  if (!t) return;
  document.documentElement.setAttribute('data-theme', t.dark ? 'dark' : 'light');
  if ($('opt-theme') && t.source) $('opt-theme').value = t.source;
}

let currentState = null;
let activePage = 'drive';
let loginMode = 'qr';
let qrStarted = false;
let searchCat = 'Все';
let searchTimer = null;
let loadedChats = null;
let syncSetupOpened = false;
let syncSetupChats = [];
let mediaItems = [];
let currentMusicIndex = -1;
let musicLoaded = false;
let mediaRequestId = 0;
let mediaShuffle = false;
let mediaRepeat = 'off';
const previewCache = new Map();
let previewTimer = null;
let previewToken = 0;
let previewBubble = null;

function hideHoverPreview() {
  clearTimeout(previewTimer);
  previewToken++;
  if (previewBubble) previewBubble.classList.add('hidden');
}

function hoverPreview(element, key, load) {
  if (!key) return;
  element.addEventListener('mouseenter', () => {
    clearTimeout(previewTimer);
    const token = ++previewToken;
    previewTimer = setTimeout(async () => {
      try {
        let data = previewCache.get(key);
        if (data === undefined) {
          const result = await load();
          if (result && result.ok === false) throw new Error(result.error || 'Предпросмотр недоступен.');
          data = result && result.ok ? result.data : null;
          previewCache.set(key, data);
          if (previewCache.size > 12) previewCache.delete(previewCache.keys().next().value);
        }
        if (token !== previewToken || !data || !element.isConnected) return;
        if (!previewBubble) {
          previewBubble = document.createElement('div');
          previewBubble.className = 'file-hover-preview hidden';
          document.body.appendChild(previewBubble);
        }
        if (data.startsWith('data:video/')) {
          const video = document.createElement('video');
          video.src = data;
          video.muted = true;
          video.autoplay = true;
          video.loop = true;
          video.playsInline = true;
          previewBubble.replaceChildren(video);
        } else {
          const image = document.createElement('img');
          image.src = data;
          image.alt = 'Предварительный просмотр';
          previewBubble.replaceChildren(image);
        }
        const rect = element.getBoundingClientRect();
        previewBubble.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 260))}px`;
        previewBubble.style.top = `${Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 210))}px`;
        previewBubble.classList.remove('hidden');
      } catch (error) {
        if (token !== previewToken || !element.isConnected) return;
        if (!previewBubble) {
          previewBubble = document.createElement('div');
          previewBubble.className = 'file-hover-preview hidden';
          document.body.appendChild(previewBubble);
        }
        previewBubble.textContent = `Предпросмотр недоступен: ${error.message || error}`;
        previewBubble.title = error.message || String(error);
        const rect = element.getBoundingClientRect();
        previewBubble.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 260))}px`;
        previewBubble.style.top = `${Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 210))}px`;
        previewBubble.classList.remove('hidden');
      }
    }, 350);
  });
  element.addEventListener('mouseleave', hideHoverPreview);
}

function showErr(msg) {
  const inLogin = !$('scr-login').classList.contains('hidden');
  if (inLogin) {
    $('login-err-txt').textContent = msg || '';
    show($('login-err'), !!msg);
  } else {
    $('global-err-txt').textContent = msg || '';
    show($('global-err'), !!msg);
  }
}

async function run(btn, fn) {
  showErr('');
  if (btn) btn.disabled = true;
  try {
    const r = await fn();
    if (r && r.ok === false) { showErr(r.error); return null; }
    return r ? r.data : null;
  } catch (e) {
    showErr(e.message || String(e));
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

function drawSyncSetupList() {
  const query = ($('sync-setup-search').value || '').trim().toLowerCase();
  const chats = syncSetupChats.filter((chat) => chat.title.toLowerCase().includes(query));
  const box = $('sync-setup-list');
  if (!chats.length) {
    box.innerHTML = `<div class="list-empty">${syncSetupChats.length ? 'Чаты не найдены.' : 'Список пуст.'}</div>`;
    return;
  }
  box.innerHTML = chats.map((chat) => `<label class="sync-setup-row">
    <input type="checkbox" class="win-check" data-sync-setup-key="${escHtml(chat.key)}" ${chat.on ? 'checked' : ''}>
    <span>${escHtml(chat.title)} <small>${escHtml(({ salvas: 'Избранное', canal: 'Канал', grupo: 'Группа' })[chat.kind] || chat.kind)}</small></span>
  </label>`).join('');
  box.querySelectorAll('[data-sync-setup-key]').forEach((checkbox) => {
    checkbox.onchange = () => {
      const chat = syncSetupChats.find((item) => item.key === checkbox.dataset.syncSetupKey);
      if (chat) chat.on = checkbox.checked;
    };
  });
}

async function abrirConfiguracaoInicialSync() {
  show($('sync-setup-modal'), true);
  $('sync-setup-retry').classList.add('hidden');
  $('sync-setup-list').innerHTML = '<div class="list-empty">Загрузка списка Telegram...</div>';
  const chats = await run(null, () => api.conversas());
  if (!chats) {
    $('sync-setup-list').innerHTML = '<div class="list-empty">Не удалось загрузить список. Проверьте подключение и повторите попытку.</div>';
    show($('sync-setup-retry'), true);
    return;
  }
  syncSetupChats = chats.map((chat) => ({ ...chat, on: false }));
  $('sync-setup-retry').classList.add('hidden');
  drawSyncSetupList();
}

async function salvarConfiguracaoInicialSync(startSync) {
  const button = $('sync-setup-save');
  button.disabled = true;
  $('sync-setup-skip').disabled = true;
  try {
    const result = await run(null, () => api.concluirConfiguracaoSync(syncSetupChats));
    if (!result) return;
    show($('sync-setup-modal'), false);
    if (startSync && result.selected > 0) run(null, () => api.sincronizar());
  } finally {
    button.disabled = false;
    $('sync-setup-skip').disabled = false;
  }
}

$('sync-setup-search').oninput = drawSyncSetupList;
$('sync-setup-mine').onclick = () => {
  syncSetupChats.forEach((chat) => { chat.on = chat.kind === 'salvas' || !!chat.criador; });
  drawSyncSetupList();
};
$('sync-setup-retry').onclick = abrirConfiguracaoInicialSync;
$('sync-setup-skip').onclick = () => salvarConfiguracaoInicialSync(false);
$('sync-setup-save').onclick = () => salvarConfiguracaoInicialSync(true);

function drawMusicList() {
  const query = ($('music-search').value || '').trim().toLowerCase();
  const folder = $('media-folder').value;
  const type = $('media-type').value;
  const matches = mediaItems
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => (!folder || track.folder === folder)
      && (!type || track.type === type)
      && `${track.title} ${track.chat} ${track.folder}`.toLowerCase().includes(query));
  const box = $('music-list');
  if (!matches.length) {
    box.innerHTML = `<div class="list-empty">${mediaItems.length ? 'Для этих фильтров ничего не найдено.' : 'Медиафайлы в выбранных чатах не найдены. Синхронизируйте нужные чаты и обновите медиатеку.'}</div>`;
    return;
  }
  box.innerHTML = matches.map(({ track, index }) => `<button class="music-track ${index === currentMusicIndex ? 'active' : ''}" data-music-index="${index}">
    <span class="music-track-title">${escHtml(track.title)}</span>
    <span class="music-track-meta">${({ audio: 'Аудио', video: 'Видео / GIF', image: 'Фото / GIF' })[track.type]} · ${escHtml(track.folder)} · ${escHtml(track.chat)} · ${fmtBytes(track.size)}</span>
  </button>`).join('');
  box.querySelectorAll('[data-music-index]').forEach((button) => {
    button.onclick = () => playMusic(Number(button.dataset.musicIndex));
  });
}

async function loadMusicList() {
  const items = await run($('btn-music-refresh'), () => api.listarMedia());
  if (!items) return;
  mediaItems = items;
  musicLoaded = true;
  currentMusicIndex = -1;
  stopCurrentMedia();
  const folders = [...new Set(items.map((item) => item.folder))].sort((a, b) => a.localeCompare(b, 'ru', { sensitivity: 'base' }));
  $('media-folder').innerHTML = '<option value="">Все папки</option>' + folders.map((folder) =>
    `<option value="${escHtml(folder)}">${escHtml(folder)}</option>`).join('');
  $('music-now').textContent = items.length
    ? `Найдено медиафайлов: ${items.length}`
    : 'В выбранных чатах пока нет поддерживаемых медиафайлов';
  drawMusicList();
}

function stopCurrentMedia() {
  mediaRequestId++;
  $('music-audio').pause();
  $('music-audio').removeAttribute('src');
  $('music-audio').load();
  $('media-video').pause();
  $('media-video').removeAttribute('src');
  $('media-video').load();
  $('media-image').removeAttribute('src');
  show($('music-audio'), false);
  show($('media-video'), false);
  show($('media-image'), false);
}

async function playMusic(index) {
  const track = mediaItems[index];
  if (!track) return;
  const requestId = ++mediaRequestId;
  $('music-audio').pause();
  $('music-audio').removeAttribute('src');
  $('music-audio').load();
  $('media-video').pause();
  $('media-video').removeAttribute('src');
  $('media-video').load();
  show($('music-audio'), false);
  show($('media-video'), false);
  show($('media-image'), false);
  currentMusicIndex = index;
  $('music-now').textContent = `${track.title} · ${track.chat}`;
  const url = await run(null, () => api.createMediaUrl(track.path));
  if (!url || requestId !== mediaRequestId) return;
  if (track.type === 'audio') {
    const player = $('music-audio');
    player.src = url;
    show(player, true);
    player.play().catch((error) => showErr(`Не удалось начать воспроизведение: ${error.message || error}`));
  } else if (track.type === 'video' && !track.title.toLowerCase().endsWith('.gif')) {
    const player = $('media-video');
    player.src = url;
    show(player, true);
    player.play().catch((error) => showErr(`Нажмите кнопку воспроизведения видео: ${error.message || error}`));
  } else {
    $('media-image').src = url;
    show($('media-image'), true);
  }
  drawMusicList();
}

function visibleMedia() {
  const query = ($('music-search').value || '').trim().toLowerCase();
  const folder = $('media-folder').value;
  const type = $('media-type').value;
  return mediaItems.map((item, index) => ({ item, index }))
    .filter(({ item }) => (!folder || item.folder === folder)
      && (!type || item.type === type)
      && `${item.title} ${item.chat} ${item.folder}`.toLowerCase().includes(query));
}

function advanceMedia(direction = 1) {
  const list = visibleMedia();
  if (!list.length) return;
  const current = list.findIndex(({ index }) => index === currentMusicIndex);
  if (mediaShuffle && direction > 0 && list.length > 1) {
    const choices = list.filter(({ index }) => index !== currentMusicIndex);
    playMusic(choices[Math.floor(Math.random() * choices.length)].index);
    return;
  }
  const next = current < 0 ? (direction > 0 ? 0 : list.length - 1) : current + direction;
  if (next >= list.length) {
    if (mediaRepeat === 'all') playMusic(list[0].index);
    return;
  }
  if (next < 0) {
    if (mediaRepeat === 'all') playMusic(list[list.length - 1].index);
    return;
  }
  playMusic(list[next].index);
}

$('music-search').oninput = drawMusicList;
$('media-folder').onchange = drawMusicList;
$('media-type').onchange = drawMusicList;
$('btn-music-refresh').onclick = loadMusicList;
$('btn-music-prev').onclick = () => advanceMedia(-1);
$('btn-music-next').onclick = () => advanceMedia(1);
$('btn-music-shuffle').onclick = (event) => {
  mediaShuffle = !mediaShuffle;
  event.currentTarget.textContent = `Перемешать: ${mediaShuffle ? 'вкл.' : 'выкл.'}`;
  event.currentTarget.setAttribute('aria-pressed', String(mediaShuffle));
};
$('btn-music-repeat').onclick = (event) => {
  mediaRepeat = ({ off: 'all', all: 'one', one: 'off' })[mediaRepeat];
  event.currentTarget.dataset.mode = mediaRepeat;
  event.currentTarget.textContent = `Повтор: ${{ off: 'выкл.', all: 'всего списка', one: 'текущего' }[mediaRepeat]}`;
};
$('music-audio').onended = () => {
  if (mediaRepeat === 'one' && currentMusicIndex >= 0) playMusic(currentMusicIndex);
  else advanceMedia(1);
};
$('media-video').onended = $('music-audio').onended;
$('music-audio').onerror = () => {
  if (currentMusicIndex >= 0 && $('music-audio').getAttribute('src')) showErr('Не удалось загрузить аудиофайл из Telegram. Проверьте подключение и повторите попытку.');
};
$('media-video').onerror = () => {
  if (currentMusicIndex >= 0 && $('media-video').getAttribute('src')) showErr('Не удалось загрузить видео из Telegram. Проверьте подключение и повторите попытку.');
};

// ===================== ПЕРЕКЛЮЧЕНИЕ СТРАНИЦ =====================
function switchPage(page) {
  activePage = page;
  document.querySelectorAll('.nav-item[data-page]').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  document.querySelectorAll('.page-sec').forEach((sec) => show(sec, sec.id === `page-${page}`));
  if (page === 'search') executarPesquisa();
  if (page === 'chats' && !loadedChats) carregarConversas();
  if (page === 'music' && !musicLoaded) loadMusicList();
  if (page === 'settings') carregarParametros();
}

document.querySelectorAll('.nav-item[data-page]').forEach((b) => {
  b.addEventListener('click', () => switchPage(b.dataset.page));
});

$('btn-close-err').onclick = () => show($('global-err'), false);

// ===================== РЕНДЕРИНГ СОСТОЯНИЯ =====================
function render(s) {
  if (!s) return;
  currentState = s;
  if (s.theme) aplicarTemaDOM(s.theme);

  const recon = s.status === 'reconectando';
  const logged = s.status === 'conectado' || s.status === 'montado';
  show($('scr-reconnect'), recon);
  show($('scr-login'), !logged && !recon);
  show($('scr-main'), logged);
  if (logged && s.syncSetupPending && !syncSetupOpened) {
    syncSetupOpened = true;
    abrirConfiguracaoInicialSync();
  }

  if (recon) {
    $('rec-titulo').textContent = s.semRede ? 'Ожидание подключения к сети...' : 'Подключение к Telegram...';
    const lastLog = s.log && s.log[s.log.length - 1];
    $('rec-detalhe').textContent = lastLog ? lastLog.replace(/^\[[^\]]+\]\s*/, '') : 'Проверка сохранённой сессии...';
    return;
  }

  // Обновление информации о прокси и ключе API
  const proxyLabel = s.proxy && s.proxy.enabled
    ? `Активен ${s.proxy.type.toUpperCase()}: ${s.proxy.host}:${s.proxy.port}`
    : 'Прямое подключение';
  $('login-proxy-status').textContent = proxyLabel;
  $('cfg-proxy-desc').textContent = proxyLabel;

  const apiLabel = s.customApi
    ? `Задан API ID приложения: ${s.customApiId}`
    : s.hasApi
      ? 'Общий ключ приложения настроен'
      : 'В сборку не добавлен общий ключ приложения';
  $('login-api-status').textContent = apiLabel;
  $('cfg-api-desc').textContent = apiLabel;
  show($('btn-reset-login-api'), !!s.customApi);
  show($('btn-cfg-api-reset'), !!s.customApi);

  if (!logged) {
    const needCode = s.status === 'aguardando-codigo';
    const needPw = s.status === 'aguardando-senha';
    show($('login-tabs'), !needCode && !needPw);
    show($('pane-qr'), !needCode && !needPw && loginMode === 'qr');
    show($('pane-phone'), !needCode && !needPw && loginMode === 'phone');
    show($('pane-code'), needCode);
    show($('pane-pw'), needPw);
    if (loginMode === 'qr' && !needCode && !needPw) {
      show($('qr-api-required'), !s.hasApi);
      if (s.qr && s.qr.dataUrl) {
        $('qr-img').src = s.qr.dataUrl;
        show($('qr-img'), true);
        show($('qr-wait'), false);
      } else {
        show($('qr-img'), false);
        show($('qr-wait'), !!s.hasApi);
        if (s.hasApi && !qrStarted && s.status === 'desconectado') {
          qrStarted = true;
          api.qrIniciar();
        }
      }
    }
    return;
  }

  qrStarted = false;

  // Боковая панель аккаунта
  const nome = (s.user && (s.user.name || s.user.username || '+' + s.user.phone)) || 'Аккаунт';
  $('u-name').textContent = nome;
  $('u-avatar').textContent = (nome[0] || 'Т').toUpperCase();
  show($('u-premium'), !!(s.user && s.user.premium));
  $('u-sub').textContent = s.channel ? `Канал «${s.channel.title}»` : 'Канал хранилища';

  // Бейджи в навигации
  if (s.vault && s.vault.configured) {
    $('nav-vault-badge').textContent = s.vault.unlocked ? 'Откр.' : 'Заблок.';
    show($('nav-vault-badge'), true);
  } else {
    show($('nav-vault-badge'), false);
  }
  const trashCount = (s.trash && s.trash.count) || 0;
  $('nav-trash-badge').textContent = String(trashCount);
  show($('nav-trash-badge'), trashCount > 0);

  // Диск и скорость
  const m = s.mounted;
  const sp = s.speed || { downBps: 0, upBps: 0 };
  const hasSpeed = sp.downBps > 2048 || sp.upBps > 2048;

  if (m) {
    $('nav-drive-hint').textContent = `Диск ${m.letter}:${m.readOnly ? ' (чтение)' : ''}`;
    $('drive-dot').className = 'status-dot ok';
    if (hasSpeed) {
      const parts = [];
      if (sp.downBps > 2048) parts.push('↓ ' + fmtSpeed(sp.downBps));
      if (sp.upBps > 2048) parts.push('↑ ' + fmtSpeed(sp.upBps));
      $('drive-pill-txt').textContent = parts.join(' · ');
    } else {
      $('drive-pill-txt').textContent = `Диск ${m.letter}: активен`;
    }
    $('drv-headline').textContent = `Локальный диск (${m.letter}:) подключён`;
    $('drv-subline').textContent = (m.mode === 'rclone'
      ? 'Полный режим WinFsp — без ограничения 50 МБ'
      : 'Базовый режим WebDAV Windows — файлы до 50 МБ') + (m.readOnly ? ' · Только чтение' : '');
  } else {
    $('nav-drive-hint').textContent = 'Диск отключён';
    $('drive-dot').className = 'status-dot';
    $('drive-pill-txt').textContent = 'Отключён';
    $('drv-headline').textContent = 'Виртуальный диск отключён';
    $('drv-subline').textContent = 'Выберите свободную букву и подключите диск к Проводнику Windows.';
  }

  show($('winfsp-bar'), (!s.winfsp || (m && m.mode !== 'rclone')) && s.rclone);

  // Список букв диска
  const sel = $('sel-letter');
  const letters = s.freeLetters && s.freeLetters.length ? s.freeLetters : [s.letter || 'T'];
  const curLetter = (m && m.letter) || s.letter || 'T';
  const listL = letters.includes(curLetter) ? letters : [curLetter, ...letters];
  if (sel.dataset.list !== listL.join(',')) {
    sel.dataset.list = listL.join(',');
    sel.innerHTML = listL.map((l) => `<option value="${l}">${l}:</option>`).join('');
  }
  sel.value = curLetter;
  sel.disabled = !!m;
  show($('btn-mount'), !m);
  show($('btn-open'), !!m);
  show($('btn-unmount'), !!m);

  // Статистика
  $('st-bytes').textContent = fmtBytes(s.stats.bytes);
  $('st-files').textContent = s.stats.files.toLocaleString('ru-RU');
  $('st-dirs').textContent = Math.max(0, s.stats.dirs - 1).toLocaleString('ru-RU');
  $('st-part').textContent = s.user && s.user.premium ? '3,9 ГБ' : '1,9 ГБ';

  // Только чтение
  $('chk-ro').checked = !!s.readOnly;
  $('lbl-ro').textContent = s.readOnly ? 'Вкл.' : 'Выкл.';

  if (s.sync && s.sync.ultimaBusca) {
    $('drv-sync-desc').textContent = `Последняя проверка индекса в Telegram: ${fmtRelTime(s.sync.ultimaBusca)}`;
  }

  // Активные передачи с живой скоростью и ETA
  const acts = s.activity || [];
  const queue = s.transferQueue || [];
  show($('transfers-sec'), acts.length > 0 || queue.length > 0);
  if (acts.length) {
    const tipoRu = { recebendo: 'Кэширование', enviando: 'Отправка в Telegram', baixando: 'Скачивание' };
    $('transfers-list').innerHTML = acts.map((a) => {
      const pct = a.total ? Math.min(100, Math.round((a.done / a.total) * 100)) : 0;
      const spd = fmtSpeed(a.speedBps);
      const eta = fmtEta(a.etaSec);
      const meta = [
        a.total ? `${fmtBytes(a.done)} из ${fmtBytes(a.total)} (${pct}%)` : fmtBytes(a.done),
        spd,
        eta,
      ].filter(Boolean).join(' · ');
      const previewAttrs = a.previewPath
        ? `data-preview-path="${escHtml(a.previewPath)}"`
        : a.previewId ? `data-preview-transfer="${escHtml(a.previewId)}"` : '';
      return `<div class="transfer-item" ${previewAttrs}>
        <div class="transfer-head">
          <span class="transfer-name"><b>${tipoRu[a.type] || a.type}:</b> ${escHtml(a.name)}</span>
          <span class="transfer-stats">${escHtml(meta)}</span>
        </div>
        <div class="win-progress"><div style="width:${a.total ? pct : 35}%"></div></div>
      </div>`;
    }).join('');
  } else {
    $('transfers-list').innerHTML = '';
  }
  const queueBox = $('transfers-queue');
  if (!queue.length) {
    queueBox.innerHTML = '<div class="list-empty">Очередь пуста.</div>';
  } else {
    const statusText = { queued: 'Ожидает отправки', uploading: 'Отправляется', cancelling: 'Отмена…', failed: 'Ошибка', cancelled: 'Отменена', 'cleanup-failed': 'Ошибка очистки' };
    queueBox.innerHTML = queue.map((job) => {
      const done = job.total ? `${fmtBytes(job.done)} из ${fmtBytes(job.total)}` : fmtBytes(job.done);
      const actions = job.status === 'cleanup-failed'
        ? `<button class="btn btn-sm btn-danger" data-tremove="${escHtml(job.id)}">Очистить</button>`
        : ['failed', 'cancelled'].includes(job.status)
          ? `<button class="btn btn-sm" data-tretry="${escHtml(job.id)}">Повторить</button><button class="btn btn-sm btn-danger" data-tremove="${escHtml(job.id)}">Удалить</button>`
        : `<button class="btn btn-sm btn-danger" data-tcancel="${escHtml(job.id)}" ${job.status === 'cancelling' ? 'disabled' : ''}>Отменить</button>`;
      return `<div class="list-row" data-preview-transfer="${escHtml(job.id)}">
        <div class="list-main">
          <div class="list-title"><b>${escHtml(job.name)}</b> · ${escHtml(statusText[job.status] || job.status)}</div>
          <div class="list-sub">${escHtml(job.destination)} · ${escHtml(done)}${job.error ? ` · Ошибка: ${escHtml(job.error)}` : ''}</div>
        </div>
        <div class="setting-right">${actions}</div>
      </div>`;
    }).join('');
    queueBox.querySelectorAll('[data-tretry]').forEach((button) => {
      button.onclick = () => run(button, () => api.transferirRetry(button.dataset.tretry));
    });
    queueBox.querySelectorAll('[data-tcancel]').forEach((button) => {
      button.onclick = () => run(button, () => api.transferirCancelar(button.dataset.tcancel));
    });
    queueBox.querySelectorAll('[data-tremove]').forEach((button) => {
      button.onclick = () => run(button, () => api.transferirRemover(button.dataset.tremove));
    });
    queueBox.querySelectorAll('[data-preview-transfer]').forEach((row) => {
      hoverPreview(row, `transfer:${row.dataset.previewTransfer}`, () => api.previewTransfer(row.dataset.previewTransfer));
    });
  }
  $('transfers-list').querySelectorAll('[data-preview-path]').forEach((row) => {
    hoverPreview(row, `path:${row.dataset.previewPath}`, () => api.previewPath(row.dataset.previewPath));
  });
  $('transfers-list').querySelectorAll('[data-preview-transfer]').forEach((row) => {
    hoverPreview(row, `transfer:${row.dataset.previewTransfer}`, () => api.previewTransfer(row.dataset.previewTransfer));
  });

  // Страница: Сейф
  renderVault(s.vault, !!m);

  // Страница: Резервные копии
  renderBackups(s.backups);

  // Страница: Чаты и каналы
  renderSyncState(s.sync);

  // Страница: Корзина
  renderTrash(s.trash);

  // Параметры (подписи и лог)
  $('cfg-datadir').textContent = s.dataDir || '';
  if (s.miniaturas) {
    const mn = s.miniaturas;
    $('desc-mini').textContent = !mn.ligado
      ? 'Фоновая подготовка эскизов отключена.'
      : mn.total
        ? `Готово эскизов: ${mn.prontas} из ${mn.total}`
        : 'Фоновая подготовка превью для быстрого открытия папок';
  }
  const lb = $('log-box');
  if (lb) {
    const atBottom = lb.scrollHeight - lb.scrollTop - lb.clientHeight < 30;
    lb.textContent = (s.log || []).join('\n');
    if (atBottom) lb.scrollTop = lb.scrollHeight;
  }
}

// ===================== СЕЙФ =====================
function renderVault(v, isMounted) {
  if (!v) return;
  show($('vault-setup-card'), !v.configured);
  show($('vault-locked-card'), v.configured && !v.unlocked);
  show($('vault-open-card'), v.configured && v.unlocked);
  if (v.configured && v.unlocked) {
    $('vault-stats-txt').textContent = `Файлов в Сейфе: ${v.files} (${fmtBytes(v.bytes)})${v.autoUnlock ? ' · Авторазблокировка включена' : ''}`;
    $('btn-vault-open-dir').disabled = !isMounted;
  }
}

$('btn-vault-create').onclick = (e) => run(e.currentTarget, async () => {
  const p1 = $('v-pw1').value;
  const p2 = $('v-pw2').value;
  if (!p1 || p1.length < 6) throw new Error('Мастер-пароль должен содержать не менее 6 символов.');
  if (p1 !== p2) throw new Error('Введённые пароли не совпадают.');
  const r = await api.cofreConfigurar({ password: p1, remember: $('v-setup-rem').checked });
  if (r.ok) { $('v-pw1').value = ''; $('v-pw2').value = ''; }
  return r;
});

$('btn-vault-unlock').onclick = (e) => run(e.currentTarget, async () => {
  const pw = $('v-unlock-pw').value;
  const r = await api.cofreDestrancar({ password: pw, remember: $('v-unlock-rem').checked ? true : undefined });
  if (r.ok) $('v-unlock-pw').value = '';
  return r;
});
$('v-unlock-pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-vault-unlock').click(); });

$('btn-vault-lock').onclick = (e) => run(e.currentTarget, () => api.cofreTrancar({ forget: false }));
$('btn-vault-open-dir').onclick = (e) => run(e.currentTarget, () => api.abrirItemDisco('/Сейф'));

// ===================== ПОИСК ФАЙЛОВ =====================
async function executarPesquisa() {
  const q = $('search-q').value;
  const r = await api.pesquisar({ q, cat: searchCat });
  if (!r || !r.ok) return;
  const items = r.data || [];
  $('search-count-lbl').textContent = q.trim() || searchCat !== 'Все'
    ? `Найдено: ${items.length}${items.length >= 150 ? '+' : ''}`
    : `Недавние элементы (${items.length})`;
  const mounted = !!(currentState && currentState.mounted);
  const box = $('search-results');
  if (!items.length) {
    box.innerHTML = '<div class="list-empty">По вашему запросу файлы не найдены.</div>';
    return;
  }
  box.innerHTML = items.map((it) => {
    const dt = it.mtime ? new Date(it.mtime).toLocaleDateString('ru-RU') : '';
    const sub = [
      it.parent,
      it.type === 'dir' ? 'Папка' : fmtBytes(it.size),
      dt,
      it.inVault ? 'Сейф AES-256' : '',
    ].filter(Boolean).join(' · ');
    return `<div class="list-row" ${it.type === 'file' && !it.inVault ? `data-preview-path="${escHtml(it.path)}"` : ''}>
      <div class="list-main">
        <div class="list-title">${escHtml(it.name)}</div>
        <div class="list-sub">${escHtml(sub)}</div>
      </div>
      <div class="setting-right">
        <button class="btn btn-sm" data-sopen="${escHtml(it.path)}" ${mounted ? '' : 'disabled'}>Открыть</button>
        <button class="btn btn-sm" data-sshow="${escHtml(it.path)}" ${mounted ? '' : 'disabled'}>В папке</button>
        ${it.type === 'file' ? `<button class="btn btn-sm" data-shistory="${escHtml(it.path)}">Версии</button>` : ''}
      </div>
    </div>`;
  }).join('');

  box.querySelectorAll('[data-sopen]').forEach((b) => {
    b.onclick = () => run(b, () => api.abrirItemDisco(b.dataset.sopen));
  });
  box.querySelectorAll('[data-sshow]').forEach((b) => {
    b.onclick = () => run(b, () => api.mostrarItemDisco(b.dataset.sshow));
  });
  box.querySelectorAll('[data-shistory]').forEach((b) => {
    b.onclick = () => showHistory(b.dataset.shistory);
  });
  box.querySelectorAll('[data-preview-path]').forEach((row) => {
    hoverPreview(row, `path:${row.dataset.previewPath}`, () => api.previewPath(row.dataset.previewPath));
  });
}

async function showHistory(filePath) {
  const result = await run(null, () => api.listarVersoes(filePath));
  if (!result) return;
  $('history-file').textContent = filePath;
  const box = $('history-list');
  if (!result.length) {
    box.innerHTML = '<div class="list-empty">Предыдущих версий пока нет. Они появятся после изменения файла.</div>';
  } else {
    box.innerHTML = result.map((v) => `<div class="list-row">
      <div class="list-main">
        <div class="list-title">${new Date(v.mtime).toLocaleString('ru-RU')}</div>
        <div class="list-sub">${fmtBytes(v.size)}</div>
      </div>
      <button class="btn btn-sm" data-vrestore="${escHtml(v.id)}">Восстановить</button>
    </div>`).join('');
    box.querySelectorAll('[data-vrestore]').forEach((button) => {
      button.onclick = () => run(button, async () => {
        if (!confirm('Заменить текущий файл этой версией? Текущая версия останется в истории.')) return null;
        const restored = await api.restaurarVersao(filePath, button.dataset.vrestore);
        if (restored && restored.ok) {
          await showHistory(filePath);
          executarPesquisa();
        }
        return restored;
      });
    });
  }
  show($('history-panel'), true);
}

$('btn-history-close').onclick = () => show($('history-panel'), false);

$('search-q').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(executarPesquisa, 120);
});
$('btn-search-clear').onclick = () => {
  $('search-q').value = '';
  searchCat = 'Все';
  document.querySelectorAll('#search-cats .chip-btn').forEach((c) => c.classList.toggle('active', c.dataset.cat === 'Все'));
  executarPesquisa();
};
document.querySelectorAll('#search-cats .chip-btn').forEach((btn) => {
  btn.onclick = () => {
    searchCat = btn.dataset.cat;
    document.querySelectorAll('#search-cats .chip-btn').forEach((c) => c.classList.toggle('active', c === btn));
    executarPesquisa();
  };
});

// ===================== РЕЗЕРВНЫЕ КОПИИ ПАПОК ПК =====================
function renderBackups(b) {
  if (!b) return;
  show($('bkp-prog-card'), !!b.rodando);
  if (b.rodando && b.progresso) {
    const p = b.progresso;
    $('bkp-prog-title').textContent = `Резервное копирование «${p.folderName || ''}»`;
    $('bkp-prog-sub').textContent = `Отправка (${p.doneFiles || 0}/${p.totalFiles || 0}): ${p.file || ''}`;
  }
  const box = $('bkp-list');
  const jobs = b.regras || [];
  $('btn-bkp-run-all').disabled = !jobs.length || !!b.rodando;
  if (!jobs.length) {
    box.innerHTML = '<div class="list-empty">Нет настроенных папок. Нажмите «Добавить папку», чтобы автоматически сохранять важные документы или рабочие проекты на ТелегаДиск.</div>';
    return;
  }
  const intOpts = [
    [15, 'Каждые 15 мин'],
    [30, 'Каждые 30 мин'],
    [60, 'Каждый час'],
    [360, 'Каждые 6 ч'],
    [1440, 'Раз в сутки'],
  ];
  box.innerHTML = jobs.map((j) => {
    const st = j.lastError
      ? `Ошибка: ${j.lastError}`
      : j.lastRun
        ? `Скопировано ${fmtRelTime(j.lastRun)} (файлов обновлено: ${j.lastAdded || 0})`
        : 'Ещё не выполнялось';
    const selHtml = intOpts.map(([v, lbl]) => `<option value="${v}" ${Number(j.intervalMin) === v ? 'selected' : ''}>${lbl}</option>`).join('');
    const name = j.localPath ? j.localPath.replace(/\\\\$/, '').split(/[/\\\\]/).pop() : 'Папка';
    const dest = j.remotePath || '/Резервные копии';
    return `<div class="list-row">
      <div class="list-main">
        <div class="list-title"><b>${escHtml(name)}</b> → <span class="mono" style="font-size:12px">${escHtml(dest)}</span></div>
        <div class="list-sub">${escHtml(j.localPath)} · ${escHtml(st)}</div>
      </div>
      <div class="setting-right">
        <select data-bint="${escHtml(j.id)}" style="height:28px;font-size:12.5px">${selHtml}</select>
        <button class="btn btn-sm" data-bfilters="${escHtml(j.id)}">Фильтры</button>
        <button class="btn btn-sm" data-brun="${escHtml(j.id)}" ${b.rodando ? 'disabled' : ''}>Запустить</button>
        <button class="btn btn-sm btn-danger" data-bdel="${escHtml(j.id)}" ${b.rodando ? 'disabled' : ''}>Удалить</button>
      </div>
    </div>`;
  }).join('');

  box.querySelectorAll('[data-bint]').forEach((s) => {
    s.onchange = () => run(null, () => api.bkpAtualizar({ id: s.dataset.bint, intervalMin: Number(s.value) }));
  });
  box.querySelectorAll('[data-bfilters]').forEach((button) => {
    button.onclick = () => {
      const rule = jobs.find((item) => item.id === button.dataset.bfilters);
      if (!rule) return;
      const includes = prompt('Маски включения через запятую (например: Документы/**/*.pdf, *.docx). Оставьте пустым, чтобы включать все файлы.', (rule.includes || []).join(', '));
      if (includes === null) return;
      const excludes = prompt('Маски исключения через запятую (например: node_modules, **/*.tmp).', (rule.excludes || []).join(', '));
      if (excludes === null) return;
      const limit = prompt('Лимит средней скорости отправки в МБ/с; 0 — без ограничения.', String(rule.limitMBps || 0));
      if (limit === null) return;
      run(button, () => api.bkpAtualizar({
        id: rule.id,
        includes: includes.split(',').map((item) => item.trim()).filter(Boolean),
        excludes: excludes.split(',').map((item) => item.trim()).filter(Boolean),
        limitMBps: Number(limit),
      }));
    };
  });
  box.querySelectorAll('[data-brun]').forEach((btn) => {
    btn.onclick = () => run(btn, () => api.bkpExecutar(btn.dataset.brun));
  });
  box.querySelectorAll('[data-bdel]').forEach((btn) => {
    btn.onclick = () => run(btn, () => api.bkpRemover(btn.dataset.bdel));
  });
}

$('btn-bkp-add').onclick = (e) => run(e.currentTarget, async () => {
  const r = await api.escolherPastaLocal();
  if (!r || !r.ok || !r.data) return r;
  return api.bkpAdicionar({ localPath: r.data, intervalMin: 60 });
});
$('btn-bkp-run-all').onclick = (e) => run(e.currentTarget, () => api.bkpExecutar(null));
$('btn-bkp-cancel').onclick = (e) => run(e.currentTarget, () => api.bkpCancelar());

// ===================== КОРЗИНА =====================
function renderTrash(t) {
  if (!t) return;
  $('trash-summary-txt').textContent = `В Корзине: ${t.count || 0} файлов (${fmtBytes(t.bytes || 0)}) · Автоочистка через ${t.days || 30} дн.`;
  $('btn-trash-empty').disabled = !t.count;

  const box = $('trash-list');
  const items = t.items || [];
  if (!items.length) {
    box.innerHTML = '<div class="list-empty">Корзина пуста.</div>';
    return;
  }
  box.innerHTML = items.map((it) => {
    const sub = `${it.path} · ${fmtBytes(it.size)} · удалён ${fmtRelTime(it.deletedAt)}`;
    return `<div class="list-row" data-preview-trash="${escHtml(it.id)}">
      <div class="list-main">
        <div class="list-title">${escHtml(it.name)}</div>
        <div class="list-sub">${escHtml(sub)}</div>
      </div>
      <div class="setting-right">
        <button class="btn btn-sm" data-tres="${escHtml(it.id)}">Восстановить</button>
        <button class="btn btn-sm btn-danger" data-tdel="${escHtml(it.id)}">Удалить навсегда</button>
      </div>
    </div>`;
  }).join('');

  box.querySelectorAll('[data-tres]').forEach((b) => {
    b.onclick = () => run(b, () => api.lixeiraRestaurar(b.dataset.tres));
  });
  box.querySelectorAll('[data-tdel]').forEach((b) => {
    b.onclick = () => {
      if (!confirm('Безвозвратно удалить файл из Корзины и Telegram?')) return;
      run(b, () => api.lixeiraExcluir(b.dataset.tdel));
    };
  });
  box.querySelectorAll('[data-preview-trash]').forEach((row) => {
    hoverPreview(row, `trash:${row.dataset.previewTrash}`, () => api.previewTrash(row.dataset.previewTrash));
  });
}

$('btn-trash-empty').onclick = (e) => {
  if (!confirm('Окончательно удалить все файлы из Корзины и из канала Telegram?')) return;
  run(e.currentTarget, () => api.lixeiraEsvaziar());
};

// ===================== ЧАТЫ И КАНАЛЫ =====================
function renderSyncState(sy) {
  if (!sy) return;
  $('chk-sync-auto').checked = sy.auto !== false;
  $('lbl-sync-auto').textContent = sy.auto !== false ? 'Вкл.' : 'Выкл.';
  $('btn-sync-now').disabled = !!sy.rodando;
  show($('sync-prog-bar'), !!sy.rodando);
  if (sy.rodando && sy.progresso) {
    const p = sy.progresso;
    $('sync-prog-txt').textContent = `Чат ${p.atual}/${p.total}: «${p.titulo}» — добавлено файлов: ${p.novos}`;
  }
  $('chats-summary-txt').textContent = sy.marcadas
    ? `Выбрано чатов: ${sy.marcadas}${sy.ultimo ? ' · последняя синхронизация ' + fmtRelTime(sy.ultimo) : ''}${sy.conflicts ? ` · конфликтных копий: ${sy.conflicts}` : ''}`
    : 'Отметьте чаты и каналы, из которых нужно собирать файлы';

  const ocultas = (sy.pastas || []).filter((p) => p.oculta);
  show($('pastas-ocultas-sec'), ocultas.length > 0);
  if (ocultas.length) {
    $('pastas-ocultas-lista').innerHTML = ocultas.map((p) => `<div class="list-row">
      <div class="list-main">
        <div class="list-title">${escHtml(p.title)}</div>
        <div class="list-sub">Скрытая папка диска (${escHtml(p.path)})</div>
      </div>
      <button class="btn btn-sm" data-reativar="${escHtml(p.chave)}">Вернуть на диск</button>
    </div>`).join('');
    $('pastas-ocultas-lista').querySelectorAll('[data-reativar]').forEach((b) => {
      b.onclick = () => run(b, () => api.reativarPasta(b.dataset.reativar));
    });
  }

  const conflicts = (sy.conflictItems || []).slice().reverse();
  show($('sync-conflicts-sec'), conflicts.length > 0);
  if (conflicts.length) {
    $('sync-conflicts-lista').innerHTML = conflicts.map((item) => `<div class="list-row">
      <div class="list-main">
        <div class="list-title">${escHtml(item.path || 'Файл')}</div>
        <div class="list-sub">Сохранена конфликтующая копия: ${escHtml(item.conflictPath || '')}</div>
      </div>
      <div class="list-sub">${item.createdAt ? fmtRelTime(item.createdAt) : ''}</div>
    </div>`).join('');
  }
}

async function carregarConversas() {
  $('chat-lista').innerHTML = '<div class="list-empty">Загрузка списка чатов из Telegram...</div>';
  const r = await run($('btn-load-chats'), () => api.conversas());
  if (!r) { $('chat-lista').innerHTML = '<div class="list-empty">Не удалось загрузить список диалогов.</div>'; return; }
  loadedChats = r;
  desenharConversas();
}

function desenharConversas() {
  const box = $('chat-lista');
  if (!loadedChats) return;
  const q = ($('chat-busca').value || '').trim().toLowerCase();
  const vis = loadedChats.filter((c) => c.title.toLowerCase().includes(q));
  if ($('chat-sort').value === 'title') {
    vis.sort((a, b) => a.title.localeCompare(b.title, 'ru', { sensitivity: 'base' }));
  }
  if (!vis.length) {
    box.innerHTML = '<div class="list-empty">Чаты не найдены.</div>';
    return;
  }
  const tipoTxt = { salvas: 'Личное хранилище', canal: 'Канал', grupo: 'Группа' };
  box.innerHTML = vis.map((c) => `<div class="list-row">
    <div style="display:flex;align-items:center;gap:12px;min-width:0;flex:1">
      <input type="checkbox" class="win-check" data-ckey="${escHtml(c.key)}" ${c.on ? 'checked' : ''}>
      <div class="list-main">
        <div class="list-title">${escHtml(c.title)}</div>
        <div class="list-sub">${tipoTxt[c.kind] || c.kind}${c.criador && c.kind !== 'salvas' ? ' · Вы владелец' : ''}${c.jaSincronizada ? ' · синхронизирован' : ''}${c.uploadPath ? ` · загрузка: ${escHtml(c.uploadPath)}` : ''}</div>
      </div>
    </div>
    ${['grupo', 'canal'].includes(c.kind) ? `<button class="btn btn-sm ${c.uploadPath ? '' : 'btn-accent'}" data-upload-target="${escHtml(c.key)}">${c.uploadPath ? 'Отвязать загрузку' : 'Загрузка сюда'}</button>` : ''}
  </div>`).join('');

  box.querySelectorAll('input[data-ckey]').forEach((chk) => {
    chk.onchange = () => {
      const item = loadedChats.find((x) => x.key === chk.dataset.ckey);
      if (item) { item.on = chk.checked; salvarSyncDebounced(); }
    };
  });
  box.querySelectorAll('[data-upload-target]').forEach((button) => {
    button.onclick = () => {
      const item = loadedChats.find((chat) => chat.key === button.dataset.uploadTarget);
      if (!item) return;
      run(button, async () => {
        const result = await api.configurarDestinoConversa(item.key, !item.uploadPath);
        if (result && result.ok) {
          item.uploadPath = result.data ? result.data.path : null;
          desenharConversas();
        }
        return result;
      });
    };
  });
}

let syncSaveT = null;
function salvarSyncDebounced() {
  clearTimeout(syncSaveT);
  syncSaveT = setTimeout(() => {
    if (loadedChats) api.salvarSync({ conversas: loadedChats, auto: $('chk-sync-auto').checked });
  }, 250);
}

$('chat-busca').oninput = desenharConversas;
$('chat-sort').onchange = desenharConversas;
$('btn-load-chats').onclick = carregarConversas;
$('btn-mark-mine').onclick = () => {
  if (!loadedChats) return;
  loadedChats.forEach((c) => { c.on = !!(c.kind === 'salvas' || c.criador); });
  desenharConversas();
  salvarSyncDebounced();
};
$('btn-mark-none').onclick = () => {
  if (!loadedChats) return;
  loadedChats.forEach((c) => { c.on = false; });
  desenharConversas();
  salvarSyncDebounced();
};
$('chk-sync-auto').onchange = (e) => {
  $('lbl-sync-auto').textContent = e.target.checked ? 'Вкл.' : 'Выкл.';
  api.salvarSync({ conversas: loadedChats || [], auto: e.target.checked });
};
$('btn-sync-now').onclick = async (e) => {
  if (loadedChats) await api.salvarSync({ conversas: loadedChats, auto: $('chk-sync-auto').checked });
  run(e.currentTarget, () => api.sincronizar());
};

// ===================== ДИСК И АВТОРИЗАЦИЯ =====================
$('btn-mount').onclick = (e) => run(e.currentTarget, () => api.montar($('sel-letter').value));
$('btn-unmount').onclick = (e) => run(e.currentTarget, () => api.desmontar());
$('btn-open').onclick = () => api.abrirUnidade();
$('btn-winfsp').onclick = (e) => run(e.currentTarget, () => api.instalarWinfsp());
$('chk-ro').onchange = (e) => run(null, () => api.setSomenteLeitura(e.target.checked));
$('btn-check-remote').onclick = (e) => run(e.currentTarget, () => api.buscarMudancas());
$('btn-backup-now').onclick = (e) => run(e.currentTarget, () => api.backup());

// Вкладки входа
document.querySelectorAll('[data-ltab]').forEach((b) => {
  b.onclick = () => {
    loginMode = b.dataset.ltab;
    document.querySelectorAll('[data-ltab]').forEach((x) => x.classList.toggle('active', x === b));
    showErr('');
    if (loginMode === 'qr') { qrStarted = false; } else { api.qrCancelar(); }
    if (currentState) render(currentState);
  };
});

$('btn-usar-outra').onclick = () => { qrStarted = false; api.pararReconexao(); };
$('btn-rec-proxy').onclick = () => {
  qrStarted = false;
  api.pararReconexao();
  show($('login-proxy-panel'), true);
};

$('btn-code').onclick = (e) => run(e.currentTarget, async () => {
  const r = await api.enviarCodigo($('in-phone').value);
  if (r.ok) $('code-hint').textContent = r.data.viaApp ? 'Введите код из приложения Telegram' : 'Введите код из SMS';
  return r;
});
$('btn-back-phone').onclick = () => { if (currentState) { currentState.status = 'desconectado'; loginMode = 'phone'; render(currentState); } };
$('btn-signin').onclick = (e) => run(e.currentTarget, () => api.entrar($('in-code').value));
$('btn-pw').onclick = (e) => run(e.currentTarget, () => api.senha($('in-pw').value));
$('in-phone').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-code').click(); });
$('in-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-signin').click(); });
$('in-pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-pw').click(); });

// ===================== НАСТРОЙКИ ПРОКСИ И API (ВХОД + ПАРАМЕТРЫ) =====================
function bindProxyForm(prefix) {
  const selType = $(`${prefix}-type`);
  const syncType = () => {
    const needsSecret = ['mtproto', 'webproxy'].includes(selType.value);
    show($(`${prefix}-auth-socks`), !needsSecret);
    show($(`${prefix}-auth-mt`), needsSecret);
    $(`${prefix}-host`).placeholder = selType.value === 'webproxy'
      ? 'Домен relay-сервера и путь (например relay.example.com/telegram)'
      : 'Адрес прокси-сервера (IP или домен)';
    $(`${prefix}-port`).disabled = selType.value === 'webproxy';
    if (selType.value === 'webproxy' && !$(`${prefix}-port`).value) $(`${prefix}-port`).value = '443';
    $(`${prefix}-secret`).placeholder = selType.value === 'webproxy'
      ? 'Web Proxy secret (hex или base64)'
      : 'MTProto Secret (hex или base64)';
  };
  selType.onchange = syncType;

  $(`btn-${prefix}-link`).onclick = (e) => run(e.currentTarget, async () => {
    const link = $(`${prefix}-link`).value.trim();
    if (!link) throw new Error('Вставьте ссылку прокси (tg://proxy или tg://socks).');
    const r = await api.salvarProxy({ link });
    if (r.ok) { $(`${prefix}-link`).value = ''; await preencherFormsProxy(); }
    return r;
  });

  $(`btn-${prefix}-save`).onclick = (e) => run(e.currentTarget, async () => {
    const r = await api.salvarProxy({
      enabled: true,
      type: selType.value,
      host: $(`${prefix}-host`).value,
      port: Number($(`${prefix}-port`).value),
      user: $(`${prefix}-user`).value,
      pass: $(`${prefix}-pass`).value,
      secret: $(`${prefix}-secret`).value,
    });
    if (r.ok) $(`${prefix}-pass`).value = '';
    return r;
  });

  $(`btn-${prefix}-off`).onclick = (e) => run(e.currentTarget, () => api.salvarProxy({ enabled: false }));
}

async function preencherFormsProxy() {
  const r = await api.infoProxy();
  if (!r || !r.ok) return;
  const p = r.data;
  for (const pre of ['lp', 'cp']) {
    $(`${pre}-type`).value = p.type || 'socks5';
    $(`${pre}-host`).value = p.host || '';
    $(`${pre}-port`).value = p.port || '';
    $(`${pre}-user`).value = p.user || '';
    $(`${pre}-secret`).value = p.secret || '';
    $(`${pre}-pass`).placeholder = p.hasPass ? 'Пароль сохранён' : 'Пароль';
    const needsSecret = ['mtproto', 'webproxy'].includes(p.type || 'socks5');
    show($(`${pre}-auth-socks`), !needsSecret);
    show($(`${pre}-auth-mt`), needsSecret);
    $(`${pre}-host`).placeholder = p.type === 'webproxy'
      ? 'Домен relay-сервера и путь (например relay.example.com/telegram)'
      : 'Адрес прокси-сервера (IP или домен)';
    $(`${pre}-port`).disabled = p.type === 'webproxy';
    $(`${pre}-secret`).placeholder = p.type === 'webproxy'
      ? 'Web Proxy secret (hex или base64)'
      : 'MTProto Secret (hex или base64)';
  }
}

bindProxyForm('lp');
bindProxyForm('cp');

$('btn-toggle-login-proxy').onclick = async () => {
  const p = $('login-proxy-panel');
  const open = p.classList.contains('hidden');
  if (open) await preencherFormsProxy();
  show(p, open);
};
$('btn-cfg-proxy-toggle').onclick = async () => {
  const p = $('cfg-proxy-panel');
  const open = p.classList.contains('hidden');
  if (open) await preencherFormsProxy();
  show(p, open);
};

$('btn-toggle-login-api').onclick = () => show($('login-api-panel'), $('login-api-panel').classList.contains('hidden'));
$('btn-save-login-api').onclick = (e) => run(e.currentTarget, async () => {
  qrStarted = false;
  const r = await api.salvarChaveApi({ apiId: $('login-api-id').value, apiHash: $('login-api-hash').value });
  if (r.ok) { $('login-api-hash').value = ''; show($('login-api-panel'), false); }
  return r;
});
$('btn-reset-login-api').onclick = (e) => run(e.currentTarget, async () => {
  qrStarted = false;
  const r = await api.salvarChaveApi({ apiId: '', apiHash: '' });
  if (r.ok) { $('login-api-id').value = ''; $('login-api-hash').value = ''; }
  return r;
});

$('btn-cfg-api-save').onclick = (e) => run(e.currentTarget, async () => {
  const r = await api.salvarChaveApi({ apiId: $('cfg-api-id').value, apiHash: $('cfg-api-hash').value });
  if (r.ok) $('cfg-api-hash').value = '';
  return r;
});
$('btn-cfg-api-reset').onclick = (e) => run(e.currentTarget, async () => {
  const r = await api.salvarChaveApi({ apiId: '', apiHash: '' });
  if (r.ok) { $('cfg-api-id').value = ''; $('cfg-api-hash').value = ''; }
  return r;
});

// ===================== ПАРАМЕТРЫ =====================
async function carregarParametros() {
  const o = await run(null, () => api.opcoes());
  if (o) {
    $('opt-theme').value = o.theme || 'system';
    $('opt-automount').checked = !!o.autoMount;
    $('opt-autostart').checked = !!o.autoStart;
    $('opt-cache').value = String(o.cacheSizeGB || 10);
    $('opt-bw').value = String(o.bwLimitMBps || 0);
    $('opt-mini').checked = o.miniaturas !== false;
    $('hint-portable').textContent = o.portable
      ? 'Портативный режим: не перемещайте папку программы при включённом автозапуске'
      : 'Старт в свёрнутом виде в области уведомлений Windows';
  }
  const k = await run(null, () => api.infoChaveApi());
  if (k) $('cfg-api-id').value = k.apiId || '';
  await preencherFormsProxy();
}

$('btn-diagnose').onclick = (event) => run(event.currentTarget, async () => {
  const result = await api.diagnosticar();
  if (!result || !result.ok) return result;
  const labels = { ok: 'OK', warning: 'Внимание', error: 'Ошибка' };
  $('diagnose-results').innerHTML = result.data.checks.map((check) => `
    <div class="list-row">
      <div class="list-main">
        <div class="list-title"><b>${labels[check.status] || check.status}</b></div>
        <div class="list-sub">${escHtml(check.message)}</div>
      </div>
    </div>`).join('');
  show($('diagnose-results'), true);
  return result;
});

$('opt-theme').onchange = (e) => run(null, async () => {
  const r = await api.definirTema(e.target.value);
  if (r.ok) aplicarTemaDOM(r.data);
  return r;
});
$('opt-automount').onchange = (e) => api.salvarOpcoes({ autoMount: e.target.checked });
$('opt-autostart').onchange = (e) => api.salvarOpcoes({ autoStart: e.target.checked });
$('opt-cache').onchange = (e) => api.salvarOpcoes({ cacheSizeGB: Number(e.target.value) });
$('opt-bw').onchange = (e) => api.salvarOpcoes({ bwLimitMBps: Number(e.target.value) });
$('opt-mini').onchange = (e) => api.salvarOpcoes({ miniaturas: e.target.checked });
$('btn-limpar-prev').onclick = (e) => run(e.currentTarget, () => api.limparPrevias());
$('btn-open-datadir').onclick = () => api.abrirDados();
async function logout(e) {
  qrStarted = false;
  loadedChats = null;
  mediaItems = [];
  musicLoaded = false;
  currentMusicIndex = -1;
  stopCurrentMedia();
  show($('sync-setup-modal'), false);
  await run(e.currentTarget, () => api.sair());
}
$('btn-logout').onclick = logout;
$('btn-main-logout').onclick = logout;

// ===================== ИНИЦИАЛИЗАЦИЯ =====================
api.aoMudarEstado(render);
api.aoMudarTema(aplicarTemaDOM);
api.aoErro(showErr);
api.estado().then((r) => { if (r && r.ok) render(r.data); });
