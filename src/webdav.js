'use strict';
// Локальный WebDAV-сервер (127.0.0.1) с поддержкой:
//  - прозрачного блочного шифрования AES-256-GCM для папки «/Сейф»;
//  - виртуальной Корзины (перехват DELETE из Проводника);
//  - режима «Только чтение» (защита от шифровальщиков);
//  - расчёта живой скорости МБ/с, ETA и мгновенного ограничения канала (bandwidth throttling);
//  - частей по 3900 МБ для аккаунтов Telegram Premium.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, keyOf, parentOf, baseOf, tagParte: tagMsg } = require('./index-store');
const { VAULT_ROOT, dentroDoCofre, cifrarArquivo, decifrarIntervalo } = require('./crypto-vault');
const { TransferQueue } = require('./transfer-queue');

const PART_SIZE_STD = 1900 * 1024 * 1024;
const PART_SIZE_PREMIUM = 3900 * 1024 * 1024;
const FAKE_TOTAL = 1024 ** 5;

const AVISO_COFRE_NOME = 'СЕЙФ_ЗАБЛОКИРОВАН.txt';
const AVISO_COFRE_PATH = `${VAULT_ROOT}/${AVISO_COFRE_NOME}`;
const AVISO_COFRE_BUF = Buffer.from(
  'Папка «Сейф» сейчас заблокирована.\r\n\r\nОткройте окно приложения «ТелегаДиск» -> раздел «Сейф (AES-256)» и введите мастер-пароль,\r\nчтобы получить доступ к зашифрованным файлам и папкам.\r\n',
  'utf8'
);

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const hrefOf = (p, isDir) => {
  const enc = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
};

const MIME = { '.txt': 'text/plain; charset=utf-8', '.html': 'text/html', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.pdf': 'application/pdf', '.zip': 'application/zip' };
const STREAMABLE_MEDIA = new Set(['.mp3', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.flac', '.mp4', '.webm', '.gif', '.jpg', '.jpeg', '.png', '.webp', '.bmp']);

const etagParte = (x) => (x.chat ? `${x.chat.type[0]}${x.chat.id || ''}.${x.msgId}` : x.msgId);

class DriveServer {
  constructor({ index, storage, tmpDir, token, log, onActivity, ganchos, opcoes }) {
    this.index = index;
    this.ganchos = ganchos || {};
    this.opcoes = opcoes || {}; // isReadOnly, confirmDelete, getVaultKey, hasVault, getPartSize, getBwLimitMBps
    this.storage = storage;
    this.tmpDir = tmpDir;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.server = null;
    this.port = 0;
    this.active = new Map();
    this.playbackTokens = new Map();
    this._orphanDeleteQueue = Promise.resolve();
    this._bwBucket = { tokens: 0, lastAt: Date.now() };
    this.transferQueue = new TransferQueue({
      directory: tmpDir,
      runJob: (job, signal, progress, saveJob) => this._runUploadJob(job, signal, progress, saveJob),
      onRemove: async (job) => {
        const groups = new Map();
        for (const part of job.uploadedParts || []) {
          const key = part.chat ? JSON.stringify(part.chat) : '';
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(part.msgId);
        }
        for (const [key, ids] of groups) {
          await this.storage.deleteMessages(ids, key ? JSON.parse(key) : null);
        }
      },
      onChange: () => this.onActivity(),
      log: this.log,
    });
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  _readOnly() { return !!(this.opcoes.isReadOnly && this.opcoes.isReadOnly()); }
  _vaultKey() { return this.opcoes.getVaultKey ? this.opcoes.getVaultKey() : null; }
  _hasVault() { return !!(this.opcoes.hasVault && this.opcoes.hasVault()); }
  _partSize() { return (this.opcoes.getPartSize && this.opcoes.getPartSize()) || PART_SIZE_STD; }
  _bwLimitBps() {
    const mb = this.opcoes.getBwLimitMBps ? Number(this.opcoes.getBwLimitMBps()) : 0;
    return mb > 0 ? mb * 1024 * 1024 : 0;
  }

  async _throttle(bytes) {
    const rate = this._bwLimitBps();
    if (!rate || bytes <= 0) return;
    const now = Date.now();
    const dt = Math.max(0, (now - this._bwBucket.lastAt) / 1000);
    this._bwBucket.lastAt = now;
    this._bwBucket.tokens = Math.min(rate, this._bwBucket.tokens + dt * rate);
    if (this._bwBucket.tokens >= bytes) {
      this._bwBucket.tokens -= bytes;
      return;
    }
    const deficit = bytes - this._bwBucket.tokens;
    this._bwBucket.tokens = 0;
    const waitMs = Math.min(2000, Math.ceil((deficit / rate) * 1000));
    if (waitMs > 5) await new Promise((r) => setTimeout(r, waitMs));
    this._bwBucket.lastAt = Date.now();
  }

  async _uploadWithRetry(localPath, displayName, caption, onProgress, ref, signal) {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (signal.aborted) throw new Error('USER_CANCELED');
        return await this.storage.uploadFile(localPath, displayName, caption, onProgress, ref, signal);
      } catch (err) {
        lastError = err;
        const text = String(err.message || err.errorMessage || '');
        if (signal.aborted || /USER_CANCELED|прогресса|длительность загрузки/.test(text)) throw err;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
      }
    }
    throw lastError;
  }

  async _runUploadJob(job, signal, progress, saveJob) {
    const emCofre = !!job.vault;
    const vKey = emCofre ? this._vaultKey() : null;
    if (emCofre && !vKey) throw new Error('Сейф заблокирован. Разблокируйте его и повторите передачу.');
    const ref = emCofre ? null : (this.ganchos.canalPara ? await this.ganchos.canalPara(job.destination) : null);
    const parts = job.uploadedParts || [];
    let sent = parts.reduce((sum, part) => sum + (part.size || 0), 0);
    const activity = this._track('enviando', job.name, job.size, null, job.id);
    try {
      for (let i = parts.length; i < job.files.length; i++) {
        if (signal.aborted) throw new Error('USER_CANCELED');
        const filePath = job.files[i];
        const st = fs.statSync(filePath);
        if (st.size === 0) continue;
        await this._throttle(Math.min(st.size, 4 * 1024 * 1024));
        let part;
        if (emCofre) {
          const encFile = filePath + '.enc';
          try {
            const { plainSize, cipherSize } = await cifrarArquivo(vKey, filePath, encFile);
            const blindName = `vault_${crypto.randomBytes(8).toString('hex')}.enc`;
            const r = await this._uploadWithRetry(encFile, blindName, '🔒 #telegadisk-vault', (frac) => {
              const done = sent + Math.round(frac * plainSize);
              this._addProgress(activity, done);
              progress(done);
            }, null, signal);
            part = { msgId: r.msgId, size: plainSize, plainSize, cipherSize, enc: true };
          } finally {
            fs.rmSync(encFile, { force: true });
          }
        } else {
          const partName = job.files.length > 1 ? `${job.name}.part${String(i + 1).padStart(3, '0')}` : job.name;
          const caption = `📁 ${job.destination}${job.files.length > 1 ? ` (часть ${i + 1}/${job.files.length})` : ''}`;
          const uploadCaption = this.ganchos.legendaPara
            ? this.ganchos.legendaPara(job.destination, caption)
            : caption;
          const r = await this._uploadWithRetry(filePath, partName, uploadCaption, (frac) => {
            const done = sent + Math.round(frac * st.size);
            this._addProgress(activity, done);
            progress(done);
          }, ref, signal);
          part = ref ? { msgId: r.msgId, size: st.size, chat: ref, dono: true } : { msgId: r.msgId, size: st.size };
        }
        parts.push(part);
        job.uploadedParts = parts;
        sent += part.size || 0;
        saveJob();
      }

      if (signal.aborted) throw new Error('USER_CANCELED');
      job.commitStarted = true;
      const old = this.index.putFile(job.destination, { size: job.size, parts });
      await this._deleteOrphans(old);
      return true;
    } finally {
      this._untrack(activity);
    }
  }

  listen(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
      this.server.requestTimeout = 600000; // 10 минут — достаточно для больших файлов
      this.server.headersTimeout = 62000;
      this.server.keepAliveTimeout = 30000;
      this.server.on('error', reject);
      this.server.listen(port, '127.0.0.1', () => {
        this.port = this.server.address().port;
        this.transferQueue.resume();
        resolve(this.port);
      });
    });
  }

  close() {
    if (!this.server) return Promise.resolve();
    const server = this.server;
    this.server = null;
    return new Promise((resolve) => {
      server.close(resolve);
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  createMediaUrl(filePath) {
    const node = this.index.get(filePath);
    if (!node || node.type !== 'file' || !STREAMABLE_MEDIA.has(path.extname(node.path).toLowerCase())) {
      throw new Error('Медиафайл недоступен для воспроизведения.');
    }
    const now = Date.now();
    for (const [token, entry] of this.playbackTokens) {
      if (entry.expiresAt <= now) this.playbackTokens.delete(token);
    }
    while (this.playbackTokens.size >= 200) this.playbackTokens.delete(this.playbackTokens.keys().next().value);
    const token = crypto.randomBytes(24).toString('hex');
    this.playbackTokens.set(token, { path: node.path, expiresAt: now + 60 * 60 * 1000 });
    return `http://127.0.0.1:${this.port}/_telegadisk-player/${token}`;
  }

  _fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EINVAL: 400, ELOCKED: 423 };
    const code = map[e.code] || 500;
    if (code === 500) this.log('Ошибка WebDAV:', e.stack || e.message);
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    res.end(String(e.message || e));
  }

  _track(type, name, total, previewPath = null, previewId = null) {
    const id = crypto.randomBytes(4).toString('hex');
    const now = Date.now();
    const t = { id, type, name, done: 0, total, previewPath, previewId, started: now, speedBps: 0, etaSec: null, _samples: [{ at: now, done: 0 }] };
    this.active.set(id, t);
    this.onActivity();
    return t;
  }

  _addProgress(t, newDone) {
    t.done = newDone;
    const now = Date.now();
    const s = t._samples;
    if (!s.length || now - s[s.length - 1].at >= 350) {
      s.push({ at: now, done: newDone });
      while (s.length > 2 && now - s[0].at > 4000) s.shift();
      const first = s[0];
      const dt = (now - first.at) / 1000;
      if (dt >= 0.3) {
        t.speedBps = Math.max(0, Math.round((newDone - first.done) / dt));
        t.etaSec = t.speedBps > 0 && t.total > newDone ? Math.ceil((t.total - newDone) / t.speedBps) : null;
      }
    }
    if (now - (t._aviso || 0) > 600) {
      t._aviso = now;
      this.onActivity();
    }
  }

  _untrack(t) { this.active.delete(t.id); this.onActivity(); }

  transferSummary() {
    let downBps = 0, upBps = 0;
    for (const a of this.active.values()) {
      if (a.type === 'baixando') downBps += a.speedBps || 0;
      else if (a.type === 'enviando' || a.type === 'recebendo') upBps += a.speedBps || 0;
    }
    return { downBps, upBps };
  }

  _pathOf(req) {
    const u = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { p = u.pathname; }
    return norm(p);
  }

  async _handle(req, res) {
    const playbackMatch = /^\/_telegadisk-player\/([a-f0-9]{48})$/.exec(new URL(req.url, 'http://x').pathname);
    if (playbackMatch) {
      const playback = this.playbackTokens.get(playbackMatch[1]);
      if (playback && playback.expiresAt > Date.now() && ['GET', 'HEAD'].includes(req.method)) {
        return this._get(req, res, playback.path);
      }
      res.writeHead(404);
      return res.end();
    }
    if (this.token) {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${this.token}`) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }); return res.end(); }
    }
    const p = this._pathOf(req);
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');

    if (this._readOnly() && ['PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY', 'LOCK', 'PROPPATCH'].includes(req.method)) {
      await this._readBody(req);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Диск подключён в режиме «Только чтение».');
    }

    if (dentroDoCofre(p) && !this._vaultKey()) {
      if (['PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY', 'LOCK', 'PROPPATCH'].includes(req.method)) {
        await this._readBody(req);
        res.writeHead(423, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Сейф заблокирован. Введите мастер-пароль в окне ТелегаДиск.');
      }
    }

    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, p);
      case 'PROPPATCH': return this._proppatch(req, res, p);
      case 'GET': case 'HEAD': return this._get(req, res, p);
      case 'PUT': return this._put(req, res, p);
      case 'DELETE': return this._delete(req, res, p);
      case 'MKCOL': return this._mkcol(req, res, p);
      case 'MOVE': case 'COPY': return this._moveCopy(req, res, p);
      case 'LOCK': return this._lock(req, res, p);
      case 'UNLOCK': res.writeHead(204); return res.end();
      default: res.writeHead(405); return res.end();
    }
  }

  _readBody(req) {
    return new Promise((resolve) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => resolve(Buffer.concat(ch).toString('utf8'))); });
  }

  _propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'ТелегаДиск' : baseOf(node.path);
    let props = `<D:displayname>${esc(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.index.stats().bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${FAKE_TOTAL - used}</D:quota-available-bytes>`;
      }
    } else {
      const ext = path.extname(node.path).toLowerCase();
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${MIME[ext] || 'application/octet-stream'}</D:getcontenttype><D:getetag>"${(node.parts || []).map(etagParte).join('-')}-${node.size}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${esc(hrefOf(node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  _virtualNoticeNode() {
    const now = Date.now();
    return { path: AVISO_COFRE_PATH, type: 'file', size: AVISO_COFRE_BUF.length, parts: [{ msgId: 0, size: AVISO_COFRE_BUF.length }], mtime: now, ctime: now };
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    if (this._hasVault() && !this._vaultKey() && keyOf(p) === keyOf(AVISO_COFRE_PATH)) {
      const xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">' + this._propXml(this._virtualNoticeNode()) + '</D:multistatus>';
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(xml);
    }
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : 1;
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node);
    if (depth > 0 && node.type === 'dir') {
      if (this._hasVault() && !this._vaultKey() && keyOf(p) === keyOf(VAULT_ROOT)) {
        xml += this._propXml(this._virtualNoticeNode());
      } else {
        const filhos = this.index.list(p);
        for (const c of filhos) xml += this._propXml(c);
        if (this.ganchos.aoListar) { try { this.ganchos.aoListar(filhos.filter((c) => c.type === 'file')); } catch {} }
      }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    const body = await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)].map((m) => m[1]).filter((n) => !['propertyupdate', 'set', 'prop', 'remove'].includes(n));
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async _get(req, res, p) {
    if (this._hasVault() && !this._vaultKey() && keyOf(p) === keyOf(AVISO_COFRE_PATH)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': AVISO_COFRE_BUF.length });
      return res.end(req.method === 'HEAD' ? '' : AVISO_COFRE_BUF);
    }
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') {
      const items = this.index.list(p).map((c) => `<li><a href="${esc(hrefOf(c.path, c.type === 'dir'))}">${esc(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${esc(node.path)}</h3><ul>${items}</ul>`);
    }
    const size = node.size || 0;
    let start = 0, end = size - 1, status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1] === '') { start = Math.max(size - Number(m[2]), 0); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }
    const ext = path.extname(node.path).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime).toUTCString(),
      ETag: `"${(node.parts || []).map(etagParte).join('-')}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    const t = this._track('baixando', baseOf(node.path), end - start + 1, node.path);
    let aborted = false;
    res.on('close', () => { aborted = true; });
    try {
      let partStart = 0;
      const vKey = this._vaultKey();
      for (const part of node.parts) {
        const pPlainSize = part.plainSize !== undefined ? part.plainSize : part.size;
        const partEnd = partStart + pPlainSize - 1;
        if (partEnd >= start && partStart <= end) {
          const s = Math.max(start, partStart) - partStart;
          const e = Math.min(end, partEnd) - partStart;
          let stream;
          if (part.enc) {
            if (!vKey) throw Object.assign(new Error('Сейф заблокирован.'), { code: 'ELOCKED' });
            stream = decifrarIntervalo(vKey, part, (cs, ce) => this.storage.readRange(part, cs, ce), s, e);
          } else {
            stream = this.storage.readRange(part, s, e);
          }
          for await (const buf of stream) {
            if (aborted) break;
            await this._throttle(buf.length);
            this._addProgress(t, t.done + buf.length);
            if (!res.write(buf)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
          }
        }
        if (aborted) break;
        partStart += pPlainSize;
      }
      res.end();
    } catch (e) {
      this.log('Ошибка чтения файла', node.path, e.message);
      res.destroy(e);
    } finally { this._untrack(t); }
  }

  async _put(req, res, p) {
    if (p === '/') { res.writeHead(405); return res.end(); }
    const emCofre = dentroDoCofre(p);
    const vKey = this._vaultKey();
    if (emCofre && !vKey) {
      await this._readBody(req);
      res.writeHead(423);
      return res.end('Сейф заблокирован');
    }
    const parent = this.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') { await this._readBody(req); res.writeHead(409); return res.end('Родительская папка не найдена'); }
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { await this._readBody(req); res.writeHead(405); return res.end(); }

    // Для зашифрованных файлов оставляем запас под GCM-оверхед (~0.05%), чтобы размер части не превысил лимит
    const maxRawPart = emCofre ? Math.floor(this._partSize() * 0.98) : this._partSize();
    const id = crypto.randomBytes(6).toString('hex');
    const files = [];
    let total = 0, cur = null, curSize = 0;
    const ends = [];
    const openPart = () => { const f = path.join(this.tmpDir, `${id}.${files.length}.part`); files.push(f); cur = fs.createWriteStream(f); curSize = 0; };
    const closePart = () => Promise.all([...ends, new Promise((r) => { if (!cur) return r(); cur.end(r); cur = null; })]);
    const tRecv = this._track('recebendo', baseOf(p), Number(req.headers['content-length']) || 0);
    try {
      await new Promise((resolve, reject) => {
        req.on('error', reject);
        req.on('aborted', () => reject(new Error('Передача отменена')));
        req.on('data', (chunk) => {
          let off = 0;
          while (off < chunk.length) {
            if (!cur) openPart();
            const take = Math.min(chunk.length - off, maxRawPart - curSize);
            const slice = chunk.subarray(off, off + take);
            if (!cur.write(slice)) { req.pause(); cur.once('drain', () => req.resume()); }
            curSize += take; total += take; off += take;
            this._addProgress(tRecv, total);
            if (curSize >= maxRawPart) { const w = cur; cur = null; ends.push(new Promise((r) => w.end(r))); }
          }
        });
        req.on('end', resolve);
      });
      await closePart();
    } catch (e) {
      await closePart();
      files.forEach((f) => fs.rm(f, { force: true }, () => {}));
      this._untrack(tRecv);
      throw e;
    }
    this._untrack(tRecv);

    const name = baseOf(p);
    try {
      await this.transferQueue.enqueue({
        name,
        destination: p,
        size: total,
        files,
        vault: emCofre,
      });
    } catch (error) {
      if (!this.transferQueue.state().some((job) => job.name === name && job.destination === p && ['failed', 'cancelled'].includes(job.status))) {
        files.forEach((file) => fs.rmSync(file, { force: true }));
      }
      throw error;
    }
    res.writeHead(existing ? 204 : 201);
    res.end();
  }

  _deleteOrphans(parts, strict = false) {
    const pending = this._orphanDeleteQueue.then(
      () => this._deleteOrphansNow(parts, strict),
      () => this._deleteOrphansNow(parts, strict)
    );
    this._orphanDeleteQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async _deleteOrphansNow(parts, strict = false) {
    parts = [...(this.index.meta.pendingDeletes || []), ...(parts || []), ...this.index.drainExpiredVersionParts()];
    const unique = new Map(parts.map((part) => [tagMsg(part), part]));
    parts = [...unique.values()];
    if (!parts || !parts.length) return;
    const used = this.index.usedTags();
    const grupos = new Map();
    let deletedMessages = 0;
    const pending = [];
    for (const x of parts) {
      if (x.chat && !x.dono) {
        if (!strict || !this.storage.isOutgoingMessage
          || !(await this.storage.isOutgoingMessage(x.chat, x.msgId))) continue;
      }
      if (used.has(tagMsg(x))) continue;
      const k = x.chat ? JSON.stringify(x.chat) : '';
      if (!grupos.has(k)) grupos.set(k, new Map());
      grupos.get(k).set(x.msgId, x);
    }
    const groupEntries = [...grupos.entries()];
    const savePending = () => {
      const current = this.index.meta.pendingDeletes || [];
      if (JSON.stringify(current) === JSON.stringify(pending)) return;
      if (pending.length) this.index.meta.pendingDeletes = pending;
      else delete this.index.meta.pendingDeletes;
      this.index.changed();
      this.index.saveNow();
    };
    for (let i = 0; i < groupEntries.length; i++) {
      const [k, messages] = groupEntries[i];
      const ids = [...messages.keys()];
      try {
        await this.storage.deleteMessages(ids, k ? JSON.parse(k) : null);
        deletedMessages += ids.length;
      } catch (e) {
        this.log('Не удалось удалить устаревшие сообщения', e.message);
        pending.push(...messages.values());
        if (strict) {
          for (const [, remaining] of groupEntries.slice(i + 1)) pending.push(...remaining.values());
          savePending();
          const error = new Error(e.message || 'Не удалось удалить сообщения из Telegram.', { cause: e });
          error.deletedMessages = deletedMessages;
          error.pendingParts = [...pending];
          throw error;
        }
      }
    }
    savePending();
  }

  async _delete(req, res, p) {
    if (keyOf(p) === keyOf(VAULT_ROOT) && this._hasVault()) {
      res.writeHead(403);
      return res.end('Корневую папку Сейфа нельзя удалить через Проводник.');
    }
    const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(p) : false;
    const emCofre = dentroDoCofre(p);
    const fileNodes = manter ? [] : this.index.collectFiles(p);
    if (fileNodes.length && this.opcoes.confirmDelete
      && !(await this.opcoes.confirmDelete({ path: p, count: fileNodes.length }))) {
      res.writeHead(403);
      return res.end('Удаление отменено пользователем.');
    }
    if (manter) {
      this.index.remove(p);
    } else {
      const snapshot = this.index.toJSON();
      try {
        const historyParts = !emCofre
          ? fileNodes.flatMap((node) => this.index.clearVersions(node.path))
          : [];
        const removed = this.index.remove(p);
        await this._deleteOrphans([...removed, ...historyParts], true);
      } catch (error) {
        if (!(error.deletedMessages > 0)) {
          this.index.fromJSON(snapshot);
          this.index.changed();
          this.index.saveNow();
        }
        throw error;
      }
    }
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.index.get(p)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(p);
    if (this.ganchos.aoCriarPasta) this.ganchos.aoCriarPasta(p);
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Отсутствует заголовок Destination'); }
    let dest;
    try { dest = norm(decodeURIComponent(new URL(destHeader, 'http://x').pathname)); } catch { res.writeHead(400); return res.end(); }
    if (dentroDoCofre(p) !== dentroDoCofre(dest)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Для переноса между Сейфом и обычными папками скопируйте файл заново, чтобы применить или снять шифрование.');
    }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.index.get(dest);
    const removed = req.method === 'MOVE' ? this.index.move(p, dest, overwrite) : this.index.copy(p, dest, overwrite);
    await this._deleteOrphans(removed);
    if (this.ganchos.aoMover) this.ganchos.aoMover(p, dest, req.method === 'COPY');
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.index.get(p)) {
      const parent = this.index.get(parentOf(p));
      if (parent && parent.type === 'dir') this.index.putFile(p, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }
}

module.exports = { DriveServer, PART_SIZE_STD, PART_SIZE_PREMIUM };
