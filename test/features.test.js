'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { IndexStore, tagParte } = require('../src/index-store');
const { importarConversas, mesclarIndices } = require('../src/sync');
const { Pastas } = require('../src/pastas');
const { BackupPastas, patternMatches } = require('../src/backup-folders');
const { TransferQueue } = require('../src/transfer-queue');
const { DriveServer } = require('../src/webdav');
const { showForegroundMessageBox } = require('../src/foreground-dialog');
const { Engine } = require('../src/engine');
const { TelegramStorage, montarTransport, infoMidia } = require('../src/telegram');
const { Mounter, driveExists } = require('../src/mount');
const { Api, HttpProxyTransport, WebProxyTransport } = require('teleproto');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'telegadisk-test-'));
}

test('conversation sync is opt-in by default and preserves explicit selections', async () => {
  const conversations = [
    { key: 'self', title: 'Избранное', kind: 'salvas', criador: true, ref: { type: 'self' } },
    { key: 'c1', title: 'Мой канал', kind: 'canal', criador: true, ref: { type: 'channel', id: '1' } },
    { key: 'c2', title: 'Чужой канал', kind: 'canal', criador: false, ref: { type: 'channel', id: '2' } },
  ];
  const engine = {
    tg: { async listarConversas() { return conversations; } },
    index: { meta: {} },
    config: { syncSetupComplete: false },
  };

  assert.deepEqual(
    (await Engine.prototype.listarConversas.call(engine)).map(({ key, on }) => [key, on]),
    [['self', false], ['c1', false], ['c2', false]]
  );

  engine.index.meta.sync = { chats: { c1: { on: true }, c2: { on: false } } };
  engine.config.syncSetupComplete = true;
  assert.deepEqual(
    (await Engine.prototype.listarConversas.call(engine)).map(({ key, on }) => [key, on]),
    [['self', false], ['c1', true], ['c2', false]]
  );
});

test('media library filters folders and includes audio, video, and photos from selected chats', () => {
  const nodes = [
    { path: '/Telegram/Избранное/Музыка/song.mp3', type: 'file', size: 4, parts: [{ msgId: 1, chat: { type: 'self' } }] },
    { path: '/Telegram/Другой канал/Музыка/hidden.ogg', type: 'file', size: 4, parts: [{ msgId: 2, chat: { type: 'channel', id: '42' } }] },
    { path: '/Telegram/Мой канал/Документы/readme.txt', type: 'file', size: 4, parts: [{ msgId: 3, chat: { type: 'channel', id: '42' } }] },
    { path: '/Telegram/Избранное/Видео/movie.mp4', type: 'file', size: 4, parts: [{ msgId: 4, chat: { type: 'self' } }] },
    { path: '/Telegram/Избранное/Фото/photo.jpg', type: 'file', size: 4, parts: [{ msgId: 5, chat: { type: 'self' } }] },
    { path: '/Сейф/secret.mp4', type: 'file', size: 4, parts: [{ msgId: 6, chat: { type: 'self' } }] },
  ];
  const engine = {
    tg: {},
    server: {},
    index: {
      meta: { sync: { chats: { self: { on: true, title: 'Избранное' }, c42: { on: false, title: 'Другой канал' } } } },
      nodes: new Map(nodes.map((node) => [node.path, node])),
    },
  };

  assert.deepEqual(Engine.prototype.listarMedia.call(engine).map(({ path: filePath, type, folder }) => [filePath, type, folder]), [
    [nodes[3].path, 'video', '/Telegram/Избранное/Видео'],
    [nodes[4].path, 'image', '/Telegram/Избранное/Фото'],
    [nodes[0].path, 'audio', '/Telegram/Избранное/Музыка'],
  ]);
});

test('changing proxy while connected verifies the Telegram session before replacing the active client', async () => {
  const config = {
    session: 'saved-session',
    proxy: { enabled: false },
    channel: { id: '1', hash: '2', title: 'ТелегаДиск' },
  };
  let saved = false;
  let disconnected = false;
  const oldClient = { async disconnect() { disconnected = true; } };
  const candidate = {
    async connect() {},
    async sessaoValida() { return true; },
    async me() { return { id: '1', name: 'Пользователь' }; },
    async ensureChannel() { return { id: '1', hash: '2', title: 'ТелегаДиск' }; },
    sessionString() { return 'new-session'; },
    async disconnect() {},
  };
  const engine = {
    config,
    status: 'conectado',
    tg: oldClient,
    user: null,
    server: { storage: oldClient },
    log() {},
    _emit() {},
    _createClient(session, proxy) {
      assert.equal(session, 'saved-session');
      assert.equal(proxy.host, 'proxy.example');
      return candidate;
    },
    saveConfig() { saved = true; },
    state() { return { proxy: this.config.proxy }; },
  };

  await Engine.prototype.salvarProxy.call(engine, {
    enabled: true,
    type: 'socks5',
    host: 'proxy.example',
    port: 1080,
  });

  assert.equal(saved, true);
  assert.equal(disconnected, true);
  assert.equal(engine.tg, candidate);
  assert.equal(engine.server.storage, candidate);
  assert.equal(engine.user.name, 'Пользователь');
  assert.equal(config.session, 'new-session');
});

test('failed proxy reconnect keeps the existing Telegram client and configuration', async () => {
  const previousProxy = { enabled: false };
  let candidateDisconnected = false;
  const oldClient = { async disconnect() {} };
  const candidate = {
    async connect() {},
    async sessaoValida() { return false; },
    async disconnect() { candidateDisconnected = true; },
  };
  const engine = {
    config: { session: 'saved-session', proxy: previousProxy },
    status: 'conectado',
    tg: oldClient,
    server: { storage: oldClient },
    log() {},
    _emit() {},
    _createClient() { return candidate; },
    saveConfig() { assert.fail('must not save an unverified proxy'); },
  };

  await assert.rejects(
    Engine.prototype.salvarProxy.call(engine, { enabled: true, type: 'socks5', host: 'bad.example', port: 1080 }),
    /сессия недействительна/i,
  );
  assert.equal(candidateDisconnected, true);
  assert.equal(engine.tg, oldClient);
  assert.equal(engine.server.storage, oldClient);
  assert.equal(engine.config.proxy, previousProxy);
});

test('media URLs stream ranges without exposing WebDAV access', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  const server = new DriveServer({
    index,
    storage: {
      async *readRange(_part, start, end) {
        yield Buffer.from('song').subarray(start, end + 1);
      },
    },
    tmpDir: dir,
    token: 'webdav-secret',
    ganchos: {},
  });
  index.mkdirp('/Telegram/Music', true);
  index.putFile('/Telegram/Music/song.mp3', { size: 4, parts: [{ msgId: 1, size: 4 }] });

  try {
    await server.listen();
    const url = server.createMediaUrl('/Telegram/Music/song.mp3');
    const response = await fetch(url, { headers: { Range: 'bytes=1-2' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await response.text(), 'on');

    const unauthorized = await fetch(`http://127.0.0.1:${server.port}/`);
    assert.equal(unauthorized.status, 401);
    assert.throws(() => server.createMediaUrl('/Telegram/Music/document.txt'), /недоступен/);
    index.putFile('/Telegram/Music/preview.gif', { size: 4, parts: [{ msgId: 2, size: 4 }] });
    const gif = await fetch(server.createMediaUrl('/Telegram/Music/preview.gif'), { headers: { Range: 'bytes=0-1' } });
    assert.equal(gif.headers.get('content-type'), 'image/gif');
    assert.equal(await gif.text(), 'so');
  } finally {
    await server.close();
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('animated Telegram documents are imported for media viewing but stickers stay excluded', () => {
  const animated = new Api.DocumentAttributeAnimated({});
  const filename = new Api.DocumentAttributeFilename({ fileName: 'loop.gif' });
  const gif = infoMidia({ id: 1, date: 1, media: { document: { mimeType: 'image/gif', size: 12, attributes: [animated, filename] } } });
  assert.equal(gif.name, 'loop.gif');
  assert.equal(gif.size, 12);

  const sticker = new Api.DocumentAttributeSticker({ alt: 'x', stickerset: new Api.InputStickerSetEmpty() });
  assert.equal(infoMidia({ id: 2, media: { document: { mimeType: 'image/webp', size: 1, attributes: [sticker] } } }), null);
});

test('drive letter probe timeout does not report a slow drive as occupied', async () => {
  const exists = await driveExists('T', () => new Promise(() => {}), 10);
  assert.equal(exists, false);
});

test('concurrent mount requests share one mount attempt', async () => {
  const mounter = Object.create(Mounter.prototype);
  let calls = 0;
  mounter._mount = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { mode: 'rclone' };
  };
  const [first, second] = await Promise.all([mounter.mount({}), mounter.mount({})]);
  assert.equal(calls, 1);
  assert.equal(first, second);
});

test('confirmation raises a hidden app above other windows and restores its previous state', async () => {
  const calls = [];
  let visible = false;
  let minimized = false;
  let alwaysOnTop = false;
  const parent = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isAlwaysOnTop: () => alwaysOnTop,
    show() { visible = true; calls.push('show'); },
    hide() { visible = false; calls.push('hide'); },
    restore() { minimized = false; visible = true; calls.push('restore'); },
    minimize() { minimized = true; calls.push('minimize'); },
    setAlwaysOnTop(value, level) {
      alwaysOnTop = value;
      calls.push(value ? `top:${level}` : 'top:off');
    },
    moveTop() { calls.push('moveTop'); },
    focus() { calls.push('focus'); },
  };
  const dialog = {
    async showMessageBox(owner, options) {
      assert.equal(owner, parent);
      assert.equal(visible, true);
      assert.equal(alwaysOnTop, true);
      assert.equal(options.title, 'Подтверждение');
      return { response: 1 };
    },
  };

  const result = await showForegroundMessageBox(dialog, parent, { title: 'Подтверждение' });

  assert.deepEqual(result, { response: 1 });
  assert.deepEqual(calls, ['show', 'top:screen-saver', 'moveTop', 'focus', 'top:off', 'hide']);
  assert.equal(visible, false);
  assert.equal(alwaysOnTop, false);
});

test('confirmation dialogs are shown one at a time', async () => {
  let releaseFirst;
  let markStarted;
  let calls = 0;
  const firstStarted = new Promise((resolve) => { markStarted = resolve; });
  const parent = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isAlwaysOnTop: () => false,
    setAlwaysOnTop() {},
    moveTop() {},
    focus() {},
  };
  const dialog = {
    showMessageBox() {
      calls++;
      if (calls === 1) {
        markStarted();
        return new Promise((resolve) => { releaseFirst = resolve; });
      }
      return Promise.resolve({ response: 1 });
    },
  };

  const first = showForegroundMessageBox(dialog, parent, {});
  await firstStarted;
  const second = showForegroundMessageBox(dialog, parent, {});
  await Promise.resolve();
  assert.equal(calls, 1);
  releaseFirst({ response: 0 });
  await Promise.all([first, second]);
  assert.equal(calls, 2);
});

test('version history retains ten prior file revisions and protects their Telegram parts', () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  try {
    for (let msgId = 1; msgId <= 12; msgId++) {
      index.putFile('/file.bin', { size: msgId, parts: [{ msgId }], mtime: msgId });
    }

    assert.equal(index.listVersions('/file.bin').length, 10);
    assert.deepEqual(
      [...index.usedTags()].sort(),
      Array.from({ length: 11 }, (_, i) => tagParte({ msgId: i + 2 })).sort(),
    );
    assert.deepEqual(index.drainExpiredVersionParts().map((part) => part.msgId), [1]);
    assert.equal(index.clearVersions('/file.bin').length, 10);
    assert.deepEqual([...index.usedTags()], [tagParte({ msgId: 12 })]);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('moving file history follows the new path and overwritten history is released', () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  try {
    index.mkdirp('/source', true);
    index.mkdirp('/target', true);
    index.putFile('/source/file.bin', { size: 1, parts: [{ msgId: 1 }], mtime: 1 });
    index.putFile('/source/file.bin', { size: 2, parts: [{ msgId: 2 }], mtime: 2 });
    index.putFile('/target/file.bin', { size: 3, parts: [{ msgId: 3 }], mtime: 3 });
    index.putFile('/target/file.bin', { size: 4, parts: [{ msgId: 4 }], mtime: 4 });

    const released = index.move('/source/file.bin', '/target/file.bin', true);
    assert.deepEqual(released.map((part) => part.msgId).sort(), [3, 4]);
    assert.equal(index.listVersions('/source/file.bin').length, 0);
    assert.deepEqual(index.listVersions('/target/file.bin').map((version) => version.size), [1]);
    assert.deepEqual([...index.usedTags()].sort(), ['tdc:1', 'tdc:2'].sort());
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync merge preserves the losing file as a stable conflict copy', () => {
  const base = { rev: 1, nodes: [{ path: '/report.txt', type: 'file', size: 1, parts: [{ msgId: 1 }], mtime: 1 }], meta: {} };
  const local = { ...base, rev: 2, nodes: [{ ...base.nodes[0], size: 2, parts: [{ msgId: 2 }], mtime: 2 }] };
  const remote = { ...base, rev: 2, nodes: [{ ...base.nodes[0], size: 3, parts: [{ msgId: 3 }], mtime: 3 }] };

  const merged = mesclarIndices(base, local, remote).json;
  const copies = merged.nodes.filter((node) => node.path.includes('(конфликт-'));
  assert.equal(copies.length, 1);
  assert.deepEqual(copies[0].parts, [{ msgId: 2 }]);
  assert.equal(merged.meta.sync.conflicts.length, 1);

  const repeated = mesclarIndices(base, merged, merged).json;
  assert.equal(repeated.nodes.filter((node) => node.path.includes('(конфликт-')).length, 1);
});

test('chat import records whether each message was sent by the authenticated account', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  const ref = { type: 'channel', id: '84', hash: '11' };
  const telegram = {
    async *varrerMidia() {
      yield { msg: { id: 1, out: true, date: 1 }, info: { name: 'mine.jpg', size: 2, mime: 'image/jpeg' } };
      yield { msg: { id: 2, out: false, date: 1 }, info: { name: 'other.jpg', size: 2, mime: 'image/jpeg' } };
    },
  };
  try {
    await importarConversas(telegram, index, [{ title: 'chat', ref }]);
    assert.equal(index.get('/Telegram/chat/Фото/mine.jpg').parts[0].dono, true);
    assert.equal(index.get('/Telegram/chat/Фото/other.jpg').parts[0].dono, false);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Telegram deletion revokes basic-group messages and previewPart reads the best available thumbnail', async () => {
  const storage = Object.create(TelegramStorage.prototype);
  let deletionRequest;
  storage._msgCache = new Map();
  storage.client = { async invoke(request) { deletionRequest = request; } };
  await storage.deleteMessages([9], { type: 'chat', id: '6' });
  assert.ok(deletionRequest instanceof Api.messages.DeleteMessages);
  assert.equal(deletionRequest.revoke, true);

  storage._message = async () => ({ media: { document: { thumbs: [{ type: 's', size: 2 }, { type: 'm', size: 4 }] } } });
  storage.readRange = async function* (part, start, end) {
    assert.equal(part.thumb, 'm');
    assert.equal(part.size, 4);
    assert.equal(start, 0);
    assert.equal(end, 3);
    yield Buffer.from('jpeg');
  };
  assert.deepEqual(await storage.previewPart({ msgId: 12 }), Buffer.from('jpeg'));
});

test('Telegram index backups are not pinned and old index messages can be unpinned', async () => {
  const dir = tempDir();
  const storage = Object.create(TelegramStorage.prototype);
  const requests = [];
  storage.peer = { channelId: 42 };
  storage.client = { async invoke(request) { requests.push(request); } };
  storage.uploadFile = async (filePath, fileName, caption) => {
    assert.equal(fileName, 'telegadisk-index.json');
    assert.equal(caption, '#telegadisk-v1 индекс rev 3');
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).rev, 3);
    return { msgId: 12 };
  };

  try {
    assert.equal(await storage.backupIndex({ rev: 3 }, dir), 12);
    assert.equal(requests.length, 0);

    await storage.unpinMessage(11);
    assert.equal(requests.length, 1);
    assert.ok(requests[0] instanceof Api.messages.UpdatePinnedMessage);
    assert.equal(requests[0].peer, storage.peer);
    assert.equal(requests[0].id, 11);
    assert.equal(requests[0].silent, true);
    assert.equal(requests[0].unpin, true);
    assert.equal(fs.existsSync(path.join(dir, 'telegadisk-index.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mapped Telegram chat receives uploads from its imported folder and unmapped imports are blocked', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  const ref = { type: 'channel', id: '42', hash: '99' };
  const conversation = { key: 'c42', title: 'Музыка группы', kind: 'grupo', ref };
  const engine = {
    index,
    tg: { peer: {}, async listarConversas() { return [conversation]; } },
    log() {},
  };
  const folders = new Pastas(engine);
  try {
    index.mkdirp('/Telegram/Музыка группы/Музыка', true);
    index.putFile('/Telegram/Музыка группы/Музыка/song.mp3', {
      size: 10,
      parts: [{ msgId: 7, chat: ref }],
      mtime: 1,
    });

    await assert.rejects(
      folders.canalPara('/Telegram/Музыка группы/Музыка/new.mp3'),
      /не назначен чат Telegram/,
    );
    const mapping = await folders.configurarDestinoConversa('c42', true);
    assert.equal(mapping.path, '/Telegram/Музыка группы');
    assert.deepEqual(await folders.canalPara('/Telegram/Музыка группы/Музыка/new.mp3'), ref);
    assert.equal(folders.legendaPara('/Telegram/Музыка группы/Музыка/new.mp3', '📁 /Telegram/...'), '');
    assert.equal(folders.legendaPara('/Другая папка/file.txt', '📁 /Другая папка/file.txt'), '📁 /Другая папка/file.txt');
    await folders.configurarDestinoConversa('c42', false);
    assert.equal(index.meta.uploadMappings.c42.off, true);
    await assert.rejects(
      folders.canalPara('/Telegram/Музыка группы/Музыка/new.mp3'),
      /не назначен чат Telegram/,
    );

    await folders.configurarDestinoConversa('c42', true);
    const sameNameChat = { key: 'c43', title: conversation.title, kind: 'grupo', ref: { ...ref, id: '43' } };
    engine.tg.listarConversas = async () => [conversation, sameNameChat];
    const secondMapping = await folders.configurarDestinoConversa('c43', true);
    assert.equal(secondMapping.path, '/Telegram/Музыка группы (2)');

    const merged = mesclarIndices(
      { nodes: [], meta: { uploadMappings: { c42: { key: 'c42', path: '/Telegram/Музыка группы', at: 1 } } } },
      { nodes: [], meta: { uploadMappings: { c42: { key: 'c42', path: '/Telegram/Музыка группы', off: true, at: 2 } } } },
      { nodes: [], meta: { uploadMappings: { c42: { key: 'c42', path: '/Telegram/Музыка группы', at: 1 } } } },
    ).json;
    assert.equal(merged.meta.uploadMappings.c42.off, true);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('glob patterns allow **/ to match root files and nested paths', () => {
  assert.equal(patternMatches('**/*.pdf', 'book.pdf'), true);
  assert.equal(patternMatches('**/*.pdf', 'archive/2024/book.pdf'), true);
  assert.equal(patternMatches('docs/*.pdf', 'docs/nested/book.pdf'), false);
});

test('backup speed limits reject invalid values instead of silently disabling the limit', () => {
  const backup = new BackupPastas({
    config: { backups: [{ id: 'rule' }] },
    saveConfig() {},
    _emit() {},
  });
  assert.throws(() => backup.atualizar('rule', { limitMBps: 'invalid' }), /от 0 до 1000/);
  assert.equal(backup.atualizar('rule', { limitMBps: 1.5 }).limitMBps, 1.5);
});

test('proxy settings create HTTP CONNECT transports with auth and Web Proxy WebSocket support', () => {
  const http = montarTransport({ enabled: true, type: 'http', host: 'proxy.example', port: 8080, user: 'user', pass: 'pass' });
  assert.ok(http instanceof HttpProxyTransport);
  assert.equal(http.options.username, 'user');
  assert.equal(http.options.password, 'pass');

  const https = montarTransport({ enabled: true, type: 'https', host: 'proxy.example', port: 443 });
  assert.equal(https.options.tls, true);

  const web = montarTransport({ enabled: true, type: 'webproxy', host: 'relay.example.com/telegram', port: 443, secret: '00112233445566778899aabbccddeeff' });
  assert.ok(web instanceof WebProxyTransport);
  assert.equal(typeof web.options.webSocket, 'function');
});

test('transfer queue recovers an interrupted upload and removes staged data after success', async () => {
  const dir = tempDir();
  const stagedFile = path.join(dir, 'staged.part');
  fs.writeFileSync(stagedFile, 'data');
  fs.writeFileSync(path.join(dir, 'upload-queue.json'), JSON.stringify({
    version: 1,
    jobs: [{ id: 'interrupted', name: 'file.bin', destination: '/file.bin', size: 4, files: [stagedFile], status: 'uploading', uploadedParts: [] }],
  }));
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const queue = new TransferQueue({
    directory: dir,
    runJob: async () => { markStarted(); return true; },
  });

  try {
    queue.resume();
    await started;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(queue.state(), []);
    assert.equal(fs.existsSync(stagedFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('removing a failed transfer invokes remote-part cleanup before deleting its manifest', async () => {
  const dir = tempDir();
  const stagedFile = path.join(dir, 'failed.part');
  fs.writeFileSync(stagedFile, 'data');
  fs.writeFileSync(path.join(dir, 'upload-queue.json'), JSON.stringify({
    version: 1,
    jobs: [{ id: 'failed', name: 'file.bin', destination: '/file.bin', size: 4, files: [stagedFile], status: 'failed', uploadedParts: [{ msgId: 7 }] }],
  }));
  let removed;
  const queue = new TransferQueue({
    directory: dir,
    runJob: async () => true,
    onRemove: async (job) => { removed = job.uploadedParts; },
  });

  try {
    await queue.remove('failed');
    assert.deepEqual(removed, [{ msgId: 7 }]);
    assert.equal(fs.existsSync(stagedFile), false);
    assert.deepEqual(queue.state(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling a queued transfer removes staged file, remote parts, and the queue entry', async () => {
  const dir = tempDir();
  const stagedFile = path.join(dir, 'queued.part');
  fs.writeFileSync(stagedFile, 'data');
  const removed = [];
  const queue = new TransferQueue({
    directory: dir,
    runJob: async () => { throw new Error('queued task must not run'); },
    onRemove: async (job) => removed.push(...job.uploadedParts),
  });

  try {
    queue.stopping = true;
    const completion = queue.enqueue({
      name: 'file.bin',
      destination: '/file.bin',
      size: 4,
      files: [stagedFile],
    }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    const [job] = queue.state();
    assert.ok(job);
    queue.jobs.get(job.id).uploadedParts = [{ msgId: 7 }];

    await queue.cancel(job.id);
    await completion;
    assert.deepEqual(removed, [{ msgId: 7 }]);
    assert.equal(fs.existsSync(stagedFile), false);
    assert.deepEqual(queue.state(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling an active transfer aborts it and never requeues it', async () => {
  const dir = tempDir();
  const stagedFile = path.join(dir, 'active.part');
  fs.writeFileSync(stagedFile, 'data');
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  let runs = 0;
  let cleaned = 0;
  const queue = new TransferQueue({
    directory: dir,
    runJob: async (_job, signal) => {
      runs++;
      started();
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('USER_CANCELED')), { once: true });
      });
    },
    onRemove: async () => { cleaned++; },
  });

  try {
    const completion = queue.enqueue({
      name: 'file.bin',
      destination: '/file.bin',
      size: 4,
      files: [stagedFile],
    }).catch(() => {});
    await running;
    const [job] = queue.state();
    await queue.cancel(job.id);
    await completion;

    assert.equal(runs, 1);
    assert.equal(cleaned, 1);
    assert.equal(fs.existsSync(stagedFile), false);
    assert.deepEqual(queue.state(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a cancellation saved before shutdown is cleaned up instead of resumed', async () => {
  const dir = tempDir();
  const stagedFile = path.join(dir, 'cancelled.part');
  fs.writeFileSync(stagedFile, 'data');
  fs.writeFileSync(path.join(dir, 'upload-queue.json'), JSON.stringify({
    version: 1,
    jobs: [{
      id: 'cancel-on-restart',
      name: 'file.bin',
      destination: '/file.bin',
      size: 4,
      files: [stagedFile],
      uploadedParts: [],
      status: 'cancelling',
    }],
  }));
  let runs = 0;
  const queue = new TransferQueue({
    directory: dir,
    runJob: async () => { runs++; },
  });

  try {
    queue.resume();
    for (let attempt = 0; attempt < 20 && queue.state().length; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(runs, 0);
    assert.equal(fs.existsSync(stagedFile), false);
    assert.deepEqual(queue.state(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drive deletion confirms first, permanently removes owned Telegram parts, and bypasses trash', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  const ref = { type: 'channel', id: '42', hash: '99' };
  const deleted = [];
  let confirmed;
  const server = new DriveServer({
    index,
    storage: { async deleteMessages(ids, chat) { deleted.push({ ids, chat }); } },
    tmpDir: dir,
    ganchos: {},
    opcoes: {
      confirmDelete: async (request) => { confirmed = request; return true; },
    },
  });
  index.mkdirp('/photos', true);
  index.putFile('/photos/photo.jpg', {
    size: 3,
    parts: [{ msgId: 7, size: 3, chat: ref, dono: true }],
    mtime: 1,
  });
  const response = {
    status: null,
    writeHead(status) { this.status = status; },
    end() {},
  };

  try {
    await server._delete({}, response, '/photos/photo.jpg');
    assert.deepEqual(confirmed, { path: '/photos/photo.jpg', count: 1 });
    assert.equal(response.status, 204);
    assert.equal(index.get('/photos/photo.jpg'), null);
    assert.deepEqual(deleted, [{ ids: [7], chat: ref }]);
    assert.deepEqual(index.meta.trash || [], []);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling permanent drive deletion leaves file and Telegram message untouched', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  let remoteDeleteCalled = false;
  const server = new DriveServer({
    index,
    storage: { async deleteMessages() { remoteDeleteCalled = true; } },
    tmpDir: dir,
    ganchos: {},
    opcoes: { confirmDelete: async () => false },
  });
  index.putFile('/photo.jpg', { size: 1, parts: [{ msgId: 1, dono: true }], mtime: 1 });
  const response = {
    status: null,
    writeHead(status) { this.status = status; },
    end() {},
  };

  try {
    await server._delete({}, response, '/photo.jpg');
    assert.equal(response.status, 403);
    assert.ok(index.get('/photo.jpg'));
    assert.equal(remoteDeleteCalled, false);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drive deletion restores the index when Telegram rejects deletion before deleting any messages', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  const server = new DriveServer({
    index,
    storage: { async deleteMessages() { throw new Error('Telegram недоступен'); } },
    tmpDir: dir,
    ganchos: {},
    opcoes: { confirmDelete: async () => true },
  });
  index.putFile('/photo.jpg', { size: 1, parts: [{ msgId: 1, dono: true }], mtime: 1 });
  const response = { writeHead() {}, end() {} };

  try {
    await assert.rejects(server._delete({}, response, '/photo.jpg'), /Telegram недоступен/);
    assert.ok(index.get('/photo.jpg'));
    assert.deepEqual(index.get('/photo.jpg').parts, [{ msgId: 1, dono: true }]);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drive deletion persists and retries Telegram messages left after a partial failure', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  const deleted = [];
  let failSecondChat = true;
  const server = new DriveServer({
    index,
    storage: {
      async deleteMessages(ids, chat) {
        if (chat.id === '43' && failSecondChat) throw new Error('Telegram недоступен');
        deleted.push({ ids, chat });
      },
    },
    tmpDir: dir,
    ganchos: {},
    opcoes: { confirmDelete: async () => true },
  });
  index.putFile('/archive.bin', {
    size: 2,
    parts: [
      { msgId: 7, size: 1, chat: { type: 'channel', id: '42' }, dono: true },
      { msgId: 8, size: 1, chat: { type: 'channel', id: '43' }, dono: true },
    ],
    mtime: 1,
  });
  const response = { writeHead() {}, end() {} };

  try {
    await assert.rejects(
      server._delete({}, response, '/archive.bin'),
      (error) => error.message === 'Telegram недоступен' && error.deletedMessages === 1
    );
    assert.equal(index.get('/archive.bin'), null);
    assert.deepEqual(index.meta.pendingDeletes.map((part) => part.msgId), [8]);
    assert.deepEqual(JSON.parse(fs.readFileSync(index.file, 'utf8')).meta.pendingDeletes.map((part) => part.msgId), [8]);

    failSecondChat = false;
    await server._deleteOrphans([]);
    assert.equal(index.meta.pendingDeletes, undefined);
    assert.deepEqual(deleted.map(({ ids }) => ids), [[7], [8]]);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orphan-message deletion requests run sequentially', async () => {
  const dir = tempDir();
  const index = new IndexStore(path.join(dir, 'index.json'));
  let releaseFirst;
  let firstStarted;
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const started = new Promise((resolve) => { firstStarted = resolve; });
  const server = new DriveServer({
    index,
    storage: {
      async deleteMessages() {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (calls === 1) {
          firstStarted();
          await new Promise((resolve) => { releaseFirst = resolve; });
        }
        active--;
      },
    },
    tmpDir: dir,
    ganchos: {},
    opcoes: {},
  });

  try {
    const first = server._deleteOrphans([{ msgId: 1, dono: true }]);
    await started;
    const second = server._deleteOrphans([{ msgId: 2, dono: true }]);
    await Promise.resolve();
    assert.equal(maxActive, 1);
    releaseFirst();
    await Promise.all([first, second]);
    assert.equal(maxActive, 1);
  } finally {
    clearTimeout(index._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pausing the queue during shutdown leaves queued work dormant until resumed', async () => {
  const dir = tempDir();
  const stagedFile = path.join(dir, 'paused.part');
  fs.writeFileSync(stagedFile, 'data');
  let releaseStart;
  const started = new Promise((resolve) => { releaseStart = resolve; });
  let runCount = 0;
  let allowComplete = false;
  const queue = new TransferQueue({
    directory: dir,
    runJob: async (_job, signal) => {
      runCount++;
      if (runCount === 1) {
        releaseStart();
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (allowComplete) return true;
      throw new Error('unexpected run');
    },
  });

  try {
    const completion = queue.enqueue({
      name: 'file.bin',
      destination: '/file.bin',
      size: 4,
      files: [stagedFile],
    }).catch(() => {});
    await started;
    queue.pause();
    await completion;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runCount, 1);
    assert.equal(queue.state()[0].status, 'queued');

    allowComplete = true;
    queue.resume();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runCount, 2);
    assert.deepEqual(queue.state(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
