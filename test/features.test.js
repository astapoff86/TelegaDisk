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
const { TelegramStorage, montarTransport } = require('../src/telegram');
const { Api, HttpProxyTransport, WebProxyTransport } = require('teleproto');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'telegadisk-test-'));
}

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
