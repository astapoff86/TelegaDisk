'use strict';
// Работа с Telegram через teleproto: прокси и загрузка файлов до 4 ГБ для Premium.
const fs = require('fs');
const path = require('path');
const bigInt = require('big-integer');
const { TelegramClient, Api, HttpProxyTransport, MTProxyTransport, SocksTransport, WebProxyTransport } = require('teleproto');
const { StringSession } = require('teleproto/sessions');
const { CustomFile } = require('teleproto/client/uploads');
const { computeCheck } = require('teleproto/Password');
const { Previas } = require('./previas');
const WebSocket = require('ws');

const CHANNEL_TITLE = 'ТелегаДиск';
const CHANNEL_MARK = '#telegadisk-v1';
const LEGACY_MARK = '#teledisco-v1';
const INDEX_FILE_NAME = 'telegadisk-index.json';
const LEGACY_INDEX_FILE_NAME = 'teledisco-indice.json';
const CHUNK = 1024 * 1024;
const PARALLEL = 4;

/** Создаёт современный транспорт teleproto для настроенного прокси. */
function montarTransport(p) {
  if (!p || !p.enabled || !p.host || !p.port) return undefined;
  const host = String(p.host).trim();
  const port = Number(p.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;

  if (p.type === 'mtproto') {
    const secret = String(p.secret || '').trim();
    if (!secret) throw new Error('Для MTProto-прокси необходимо указать Secret.');
    return new MTProxyTransport({ host, port, secret });
  }

  if (p.type === 'http' || p.type === 'https') {
    return new HttpProxyTransport({
      host,
      port,
      tls: p.type === 'https',
      timeout: 10,
      ...(p.user ? { username: String(p.user), password: String(p.pass || '') } : {}),
    });
  }

  if (p.type === 'webproxy') {
    const secret = String(p.secret || '').trim();
    if (!secret) throw new Error('Для Web Proxy необходимо указать секрет relay-сервера.');
    return new WebProxyTransport({ server: host, secret, webSocket: (url, protocols) => new WebSocket(url, protocols) });
  }

  return new SocksTransport({
    host,
    port,
    version: p.type === 'socks4' ? 4 : 5,
    timeout: 10,
    ...(p.user ? { username: String(p.user) } : {}),
    ...(p.pass ? { password: String(p.pass) } : {}),
  });
}

/** Разбирает ссылки вида tg://proxy?..., https://t.me/proxy?..., tg://socks?... */
function interpretarLinkProxy(raw) {
  const s = String(raw || '').trim();
  let u;
  try { u = new URL(s); } catch { throw new Error('Некорректная ссылка прокси.'); }
  const server = u.searchParams.get('server') || u.hostname;
  const port = Number(u.searchParams.get('port') || u.port);
  const secret = u.searchParams.get('secret');
  if (!server || !port) throw new Error('В ссылке не найдены адрес сервера или порт.');
  if (secret || u.pathname.includes('proxy') || u.host === 'proxy') {
    return { enabled: true, type: 'mtproto', host: server, port, secret: secret || '', user: '', pass: '' };
  }
  return {
    enabled: true,
    type: 'socks5',
    host: server,
    port,
    user: u.searchParams.get('user') || '',
    pass: u.searchParams.get('pass') || '',
    secret: '',
  };
}

function regiaoIconesPE(buf) {
  try {
    if (!buf || buf.length < 64 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return null;
    const nSec = buf.readUInt16LE(pe + 6), optTam = buf.readUInt16LE(pe + 20), opt = pe + 24;
    const magic = buf.readUInt16LE(opt);
    const dirs = opt + (magic === 0x20b ? 112 : 96);
    if (dirs + 24 > buf.length) return null;
    const rva = buf.readUInt32LE(dirs + 16), tam = buf.readUInt32LE(dirs + 20);
    if (!rva || !tam) return null;
    for (let i = 0, s = opt + optTam; i < nSec && s + 40 <= buf.length; i++, s += 40) {
      const va = buf.readUInt32LE(s + 12), vtam = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
      if (rva >= va && rva < va + vtam) return { inicio: rva - va + buf.readUInt32LE(s + 20), tam };
    }
  } catch {}
  return null;
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, proxy, log, cacheDir }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    const transport = montarTransport(proxy);
    const opts = {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: 'TelegaDisk Desktop',
      appVersion: '1.0.0',
      systemVersion: 'Windows 11',
    };
    if (transport) opts.transport = transport;
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, opts);
    this.client.setLogLevel('error');
    this.peer = null;
    this._msgCache = new Map();
    this._msgCacheMax = 500;
    this._login = null;
    this.previas = cacheDir ? new Previas(cacheDir) : null;
    this._filaPrev = [];
    this._naFila = new Set();
    this._trabalhando = 0;
    this._regioes = new Map();
    this._regioesMax = 200;
  }

  _msgCacheSet(key, value) {
    this._msgCache.set(key, value);
    if (this._msgCache.size > this._msgCacheMax) {
      const oldest = [...this._msgCache.entries()]
        .sort((a, b) => (a[1].at || 0) - (b[1].at || 0))
        .slice(0, this._msgCache.size - this._msgCacheMax);
      for (const [k] of oldest) this._msgCache.delete(k);
    }
  }

  _regioesSet(key, value) {
    this._regioes.set(key, value);
    if (this._regioes.size > this._regioesMax) {
      const firstKey = this._regioes.keys().next().value;
      this._regioes.delete(firstKey);
    }
  }

  sessionString() { return this.client.session.save(); }

  async connect() { await this.client.connect(); }

  async sessaoValida() {
    try { await this.client.invoke(new Api.updates.GetState()); return true; }
    catch (e) {
      if (/AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(e.errorMessage || '')) return false;
      throw e;
    }
  }

  async isAuthorized() {
    try { return await this.client.checkAuthorization(); } catch { return false; }
  }

  async me() {
    const u = await this.client.getMe();
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      username: u.username || '',
      phone: u.phone || '',
      premium: !!u.premium,
    };
  }

  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: r.phoneCodeHash };
    return { viaApp: r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Сначала запросите код подтверждения');
    try {
      const r = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone, phoneCodeHash: this._login.hash, phoneCode: String(code).trim(),
      }));
      if (r instanceof Api.auth.AuthorizationSignUpRequired) throw new Error('На этот номер не зарегистрирован аккаунт Telegram. Сначала создайте аккаунт в приложении Telegram.');
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async qrLogin(onQr, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => { if (u instanceof Api.UpdateLoginToken) { scanned = true; if (wake) wake(); } };
    this.client.addEventHandler(handler);
    const exportar = () => this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const tratar = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportar(); }
        catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        const t = await tratar(r);
        if (t.done) return { needPassword: false };
        const tok = t.token;
        const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
        onQr(url, tok.expires * 1000);
        const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((res) => { wake = res; cancel.wake = res; setTimeout(res, ms); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await tratar(await exportar());
            if (t2.done) return { needPassword: false };
          } catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        }
      }
      throw Object.assign(new Error('Вход по QR-коду отменён'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout() {
    try { await this.client.invoke(new Api.auth.LogOut()); } catch {}
  }

  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })] }));
        return { ...saved, created: false };
      } catch (e) { this.log('Сохранённый канал недоступен, поиск существующего...', e.message); this.peer = null; }
    }
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && ent.title === CHANNEL_TITLE) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          const about = full.fullChat.about || '';
          if (about.includes(CHANNEL_MARK) || about.includes(LEGACY_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
          }
        } catch {}
      }
    }
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `Хранилище виртуального диска ТелегаДиск. Не удаляйте сообщения из этого канала. ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  async uploadFile(localPath, displayName, caption, onProgress, ref, signal) {
    const size = fs.statSync(localPath).size;
    const file = new CustomFile(displayName || path.basename(localPath), size, localPath);
    let idleTimer = null;
    let absoluteTimer = null;
    let timedOut = false;
    const progressCallback = (p) => {
      resetIdle();
      if (signal && signal.aborted) {
        progressCallback.isCanceled = true;
        return;
      }
      if (onProgress) onProgress(Number(p));
    };
    progressCallback.isCanceled = !!(signal && signal.aborted);
    const cancelUpload = () => {
      progressCallback.isCanceled = true;
      rejectUpload(new Error('USER_CANCELED'));
    };
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (timedOut) return;
        timedOut = true;
        rejectUpload(new Error('Загрузка в Telegram остановилась без прогресса более 5 минут. Проверьте сеть и повторите передачу.'));
        this.client.disconnect().catch(() => {});
      }, 5 * 60 * 1000);
    };
    let rejectUpload = () => {};
    const uploadPromise = new Promise((resolve, reject) => {
      rejectUpload = reject;
      if (signal && signal.aborted) {
        reject(new Error('USER_CANCELED'));
        return;
      }
      if (signal) signal.addEventListener('abort', cancelUpload, { once: true });
      resetIdle();
      this.client.sendFile(ref ? this._peerDe(ref) : this.peer, {
        file,
        caption: (caption || '').slice(0, 1000),
        forceDocument: true,
        workers: 8,
        progressCallback,
      }).then(resolve).catch(reject);
    });
    absoluteTimer = setTimeout(() => {
      if (timedOut) return;
      timedOut = true;
      rejectUpload(new Error('Общая длительность загрузки превысила 1 час. Повторите передачу позже.'));
      this.client.disconnect().catch(() => {});
    }, 60 * 60 * 1000);
    let msg;
    try {
      msg = await uploadPromise;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (absoluteTimer) clearTimeout(absoluteTimer);
      if (signal) signal.removeEventListener('abort', cancelUpload);
    }
    this._msgCacheSet((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id, { msg, at: Date.now() });
    return { msgId: msg.id, size };
  }

  async deleteMessages(ids, ref) {
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    const channel = !ref || ref.type === 'channel';
    if (ref && !channel && !['chat', 'self'].includes(ref.type)) return;
    const peer = channel
      ? ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer
      : null;
    const pre = ref ? `${ref.type}${ref.id || ''}` : 'tdc';
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      if (channel) {
        await this.client.invoke(new Api.channels.DeleteMessages({ channel: peer, id: slice }));
      } else {
        await this.client.invoke(new Api.messages.DeleteMessages({ id: slice, revoke: true }));
      }
      slice.forEach((id) => this._msgCache.delete(pre + ':' + id));
    }
  }

  async unpinMessage(msgId) {
    await this.client.invoke(new Api.messages.UpdatePinnedMessage({
      peer: this.peer,
      id: msgId,
      silent: true,
      unpin: true,
    }));
  }

  async isOutgoingMessage(ref, msgId) {
    const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
    return !!(msg && msg.out);
  }

  async criarCanal(titulo) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(titulo).slice(0, 128),
      about: 'Папка виртуального диска ТелегаДиск. Всё, что отправлено сюда, появляется в папке на компьютере. #telegadisk-folder',
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
  }

  async renomearCanal(ref, titulo) {
    await this.client.invoke(new Api.channels.EditTitle({ channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }), title: String(titulo).slice(0, 128) }));
  }

  async encaminhar(deRef, ids, paraRef) {
    const r = await this.client.forwardMessages(this._peerDe(paraRef), { messages: ids, fromPeer: deRef ? this._peerDe(deRef) : this.peer, dropAuthor: true, silent: true });
    return ids.map((_, i) => (r[i] && r[i].id) || null);
  }

  async mensagensExistem(ref, ids) {
    const msgs = await this.client.getMessages(this._peerDe(ref), { ids });
    return ids.map((_, i) => !!(msgs[i] && msgs[i].media && !(msgs[i] instanceof Api.MessageEmpty)));
  }

  async canalExiste(ref) {
    try {
      const r = await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })] }));
      const c = r.chats && r.chats[0];
      return !!c && !(c instanceof Api.ChannelForbidden) && !c.left;
    } catch (e) {
      const m = e.errorMessage || '';
      if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/.test(m)) return false;
      return true;
    }
  }

  async meusCanais() {
    const principal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
      if (e.id.toString() === principal) continue;
      lista.push({ id: e.id.toString(), hash: e.accessHash.toString(), title: e.title || 'Канал' });
    }
    return lista;
  }

  async *varrerCanal(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerDe(ref), { minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: infoMidia(msg) };
    }
  }

  _peerDe(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Неизвестный тип чата');
  }

  async _message(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msgId;
    const c = this._msgCache.get(ck);
    if (!fresh && c && Date.now() - c.at < 30 * 60 * 1000) return c.msg;
    const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Сообщение ${msgId} не найдено (возможно, удалено в Telegram)`), { code: 'ENOENT' });
    }
    this._msgCacheSet(ck, { msg, at: Date.now() });
    return msg;
  }

  _localizacao(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return { dcId: doc.dcId, loc: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: part.thumb || '' }) };
    }
    const ph = msg.media.photo;
    const thumb = (typeof part === 'object' && part.thumb) || maiorFoto(ph).type;
    return { dcId: ph.dcId, loc: new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: thumb }) };
  }

  async _getChunk(part, offset, state) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._message(part, attempt > 0 && state.refRefresh);
        const { dcId: dcDoc, loc } = this._localizacao(msg, part);
        const dcId = state.dcId || dcDoc;
        const sender = await this.client.getSender(dcId);
        const r = await this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK,
          precise: false,
          cdnSupported: false,
        }), sender);
        return Buffer.from(r.bytes);
      } catch (e) {
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (e.seconds) { await new Promise((r) => setTimeout(r, Math.min(e.seconds, 30) * 1000)); continue; }
        if (attempt < 4) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error('Не удалось скачать фрагмент файла');
  }

  _chavePrev(part) {
    const ref = typeof part === 'object' ? part.chat : null;
    const id = typeof part === 'object' ? part.msgId : part;
    return (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + id + (part && part.thumb ? ':' + part.thumb : '');
  }

  _cacheavel(part, offset) {
    if (!this.previas) return false;
    if (offset === 0) return true;
    const size = typeof part === 'object' ? (part.cipherSize || part.size) : 0;
    if (size && offset === Math.floor((size - 1) / CHUNK) * CHUNK) return true;
    const r = this._regioes.get(this._chavePrev(part));
    return !!r && r.has(offset);
  }

  _anotarRegiao(part, buf0) {
    if (part && part.enc) return [];
    const r = regiaoIconesPE(buf0);
    if (!r) return [];
    const size = typeof part === 'object' ? part.size : 0;
    const offs = [];
    for (let o = Math.floor(r.inicio / CHUNK) * CHUNK; o < r.inicio + r.tam && offs.length < 6; o += CHUNK) {
      if (o > 0 && (!size || o < size)) offs.push(o);
    }
    if (offs.length) this._regioesSet(this._chavePrev(part), new Set(offs));
    return offs;
  }

  async _trecho(part, offset, state) {
    if (this.previas) { const b = await this.previas.ler(this._chavePrev(part), offset); if (b) { if (offset === 0) this._anotarRegiao(part, b); return b; } }
    const buf = await this._getChunk(part, offset, state);
    if (offset === 0 && this.previas) this._anotarRegiao(part, buf);
    if (this._cacheavel(part, offset)) this.previas.gravar(this._chavePrev(part), offset, buf).catch(() => {});
    return buf;
  }

  preaquecer(arquivos) {
    if (!this.previas) return;
    const RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wav|ogg|opus|pdf|docx?|xlsx?|pptx?|exe|dll|epub|psd|zip|apk)$/i;
    const FIM = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|pdf|docx|xlsx|pptx|epub|zip|apk)$/i;
    const novos = [];
    for (const f of arquivos.slice(0, 300)) {
      if (!RE.test(f.path) || !f.parts || !f.parts.length || f.parts[0].enc) continue;
      const pts = [{ part: f.parts[0], o: 0 }];
      const ult = f.parts[f.parts.length - 1];
      if (FIM.test(f.path) && ult.size > CHUNK) pts.push({ part: ult, o: Math.floor((ult.size - 1) / CHUNK) * CHUNK });
      for (const x of pts) {
        const k = this._chavePrev(x.part) + '@' + x.o;
        if (this._naFila.has(k)) continue;
        this._naFila.add(k);
        novos.push({ ...x, k });
      }
    }
    if (!novos.length) return;
    this._filaPrev = novos.concat(this._filaPrev).slice(0, 600);
    this._aquecerMensagens(novos.map((x) => x.part)).catch(() => {}).finally(() => this._rodarFila());
  }

  async _aquecerMensagens(partes) {
    const grupos = new Map();
    for (const pt of partes) {
      const ref = pt.chat || null;
      const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + pt.msgId;
      const c = this._msgCache.get(ck);
      if (c && Date.now() - c.at < 30 * 60 * 1000) continue;
      const g = JSON.stringify(ref);
      if (!grupos.has(g)) grupos.set(g, { ref, ids: [] });
      grupos.get(g).ids.push(pt.msgId);
    }
    for (const { ref, ids } of grupos.values()) {
      for (let i = 0; i < ids.length; i += 100) {
        const lote = ids.slice(i, i + 100);
        const msgs = await this.client.getMessages(this._peerDe(ref), { ids: lote });
        msgs.forEach((m) => {
          if (m && m.media && (m.media.document || m.media.photo)) this._msgCacheSet((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + m.id, { msg: m, at: Date.now() });
        });
      }
    }
  }

  _rodarFila() {
    while (this._trabalhando < 3 && this._filaPrev.length) {
      const x = this._filaPrev.shift();
      this._trabalhando++;
      (async () => {
        const buf = await this._trecho(x.part, x.o, {});
        if (x.o === 0 && !x.part.enc) {
          const extra = this._anotarRegiao(x.part, buf).map((o) => ({ part: x.part, o, k: this._chavePrev(x.part) + '@' + o }))
            .filter((y) => !this._naFila.has(y.k));
          extra.forEach((y) => this._naFila.add(y.k));
          this._filaPrev = extra.concat(this._filaPrev);
        }
      })().catch(() => {}).finally(() => { this._trabalhando--; this._naFila.delete(x.k); this._rodarFila(); });
    }
  }

  async *readRange(part, start, end) {
    if (end < start) return;
    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0;
    let paralelo = 1, lidos = 0;
    const launch = () => { while (pending.length < paralelo && next < offsets.length) { const o = offsets[next++]; pending.push({ o, p: this._trecho(part, o, state) }); } };
    launch();
    while (pending.length) {
      const { o, p } = pending.shift();
      const buf = await p;
      if (++lidos >= 2) paralelo = PARALLEL;
      launch();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < CHUNK) break;
    }
  }

  async previewPart(part) {
    const msg = await this._message(part);
    const media = msg.media;
    const candidates = media.photo?.sizes || media.document?.thumbs || [];
    const sizes = candidates
      .filter((size) => size && size.type && !(size instanceof Api.PhotoStrippedSize)
        && !(size instanceof Api.PhotoPathSize) && !(size instanceof Api.PhotoCachedSize))
      .map((size) => ({ type: size.type, size: size.size || Math.max(...(size.sizes || [0])) }))
      .filter((size) => size.size > 0 && size.size <= 1024 * 1024)
      .sort((a, b) => b.size - a.size);
    const thumbnail = sizes[0];
    if (!thumbnail) return null;
    const thumbPart = { ...part, thumb: thumbnail.type, size: thumbnail.size };
    const chunks = [];
    for await (const chunk of this.readRange(thumbPart, 0, thumbnail.size - 1)) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    return data.length === thumbnail.size ? data : null;
  }

  async listarConversas() {
    const meuCanal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [{ key: 'self', title: 'Избранное', kind: 'salvas', ref: { type: 'self' }, criador: true }];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === meuCanal) continue;
        lista.push({ key: 'c' + e.id, title: e.title || 'Без названия', kind: e.megagroup ? 'grupo' : 'canal', ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: !e.username });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        lista.push({ key: 'g' + e.id, title: e.title || 'Без названия', kind: 'grupo', ref: { type: 'chat', id: e.id.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: true });
      }
    }
    return lista;
  }

  async *varrerMidia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this._peerDe(ref);
    const vistos = new Set();
    const filtros = [new Api.InputMessagesFilterPhotoVideo(), new Api.InputMessagesFilterDocument(), new Api.InputMessagesFilterMusic()];
    for (const filter of filtros) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || vistos.has(msg.id)) continue;
        vistos.add(msg.id);
        yield { msg, info: infoMidia(msg) };
      }
    }
  }

  async backupIndex(json, tmpDir) {
    const p = path.join(tmpDir, INDEX_FILE_NAME);
    fs.writeFileSync(p, JSON.stringify(json));
    const { msgId } = await this.uploadFile(p, INDEX_FILE_NAME, `${CHANNEL_MARK} индекс rev ${json.rev}`);
    try { fs.unlinkSync(p); } catch {}
    return msgId;
  }

  async findLatestIndex(conhecido) {
    let best = null;
    for (const fname of [INDEX_FILE_NAME, LEGACY_INDEX_FILE_NAME]) {
      const msgs = await this.client.getMessages(this.peer, { limit: 30, search: fname });
      for (const m of msgs) {
        const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
        if (name !== fname) continue;
        if (!best || m.id > best.id) best = m;
      }
      if (best) break;
    }
    if (!best) return null;
    if (conhecido && best.id === conhecido) return { msgId: best.id, igual: true };
    const buf = await this.client.downloadMedia(best, {});
    const data = JSON.parse(Buffer.from(buf).toString('utf8'));
    return { msgId: best.id, data };
  }

  async disconnect() { try { await this.client.disconnect(); } catch {} }
}

function maiorFoto(ph) {
  let melhor = { type: 'x', size: 0 };
  for (const sz of ph.sizes || []) {
    if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) continue;
    const tam = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
    if (sz.type && tam >= melhor.size) melhor = { type: sz.type, size: tam };
  }
  return melhor;
}

const EXT_MIME = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac', 'audio/flac': '.flac', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk' };

function dataNome(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function infoMidia(msg) {
  const m = msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = maiorFoto(m.photo);
    if (!f.size) return null;
    return { name: `photo_${dataNome(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker)) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (video && video.roundMessage) return null;
  const mime = doc.mimeType || '';
  let name = at(Api.DocumentAttributeFilename)?.fileName;
  if (!name && audio && (audio.performer || audio.title)) name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  if (!name) name = `${video ? 'video' : audio ? 'audio' : 'file'}_${dataNome(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  return { name, size: Number(doc.size), mime };
}

module.exports = { regiaoIconesPE, infoMidia, montarTransport, interpretarLinkProxy, TelegramStorage, CHANNEL_TITLE, INDEX_FILE_NAME };
