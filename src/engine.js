'use strict';
// Центральное ядро ТелегаДиск v1.0:
// Telegram + WebDAV + WinFsp/rclone + Сейф AES-256 + Корзина + Прокси + Поиск + Автобэкап папок.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { IndexStore, baseOf, keyOf, parentOf } = require('./index-store');
const { TelegramStorage, interpretarLinkProxy } = require('./telegram');
const { DriveServer, PART_SIZE_STD, PART_SIZE_PREMIUM } = require('./webdav');
const { Mounter, winfspInstalled, freeLetters } = require('./mount');
const { lerChaveEmbutida } = require('./chave-api');
const QRCode = require('qrcode');
const { importarConversas, mesclarIndices, categoria } = require('./sync');
const { Pastas } = require('./pastas');
const { Miniaturas } = require('./miniaturas');
const { VAULT_ROOT, criarCofre, abrirCofre, abrirComChaveHex, dentroDoCofre } = require('./crypto-vault');
const { Lixeira } = require('./trash');
const { BackupPastas } = require('./backup-folders');

const PREVIEW_MAX_BYTES = 5 * 1024 * 1024;
const PREVIEW_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
};
const PREVIEW_VIDEO_MIME = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
};

function normalizaTelefone(p) {
  let s = String(p || '').trim();
  const temMais = s.startsWith('+') || s.startsWith('00');
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  if (!temMais) {
    if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
    else if (d.length === 10 && d.startsWith('9')) d = '7' + d;
  }
  if (d.startsWith('7') && !temMais && d.length !== 11) {
    throw new Error('Неполный номер. Введите номер с кодом страны, например: +7 900 000-00-00');
  }
  if (d.length < 8 || d.length > 15) {
    throw new Error('Некорректный номер. Введите номер в международном формате, например: +7 900 000-00-00');
  }
  return '+' + d;
}

const comTempo = (p, ms) => {
  let timer;
  return Promise.race([
    p,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('превышено время ожидания')), ms); }),
  ]).finally(() => clearTimeout(timer));
};

class Engine {
  constructor({ dataDir, rclonePath, config, saveConfig, log, onState, confirmDelete }) {
    this.dataDir = dataDir;
    this.config = config || {};
    this.saveConfig = saveConfig || (() => {});
    if (this.config.proxy && this.config.proxy.secret && !this.config.proxySecret) {
      this.config.proxySecret = this.config.proxy.secret;
      delete this.config.proxy.secret;
      this.saveConfig(this.config);
    }
    this.logLines = [];
    this.log = (...a) => {
      const line = `[${new Date().toLocaleTimeString('ru-RU')}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      this.logLines.push(line); if (this.logLines.length > 300) this.logLines.shift();
      if (log) log(line);
      this._emit();
    };
    this.onState = onState || (() => {});
    this.confirmDelete = confirmDelete || null;
    this.tg = null;
    this.index = new IndexStore(path.join(dataDir, 'indice.json'));
    this.lixeira = new Lixeira(this.index);
    this.backups = new BackupPastas(this);
    this._vaultKey = null;
    this.server = null;
    this.mounter = new Mounter({ rclonePath, cacheDir: path.join(dataDir, 'cache'), log: this.log });
    this.mounter.onUnexpectedExit = (code, error) => {
      this.miniaturas.parar();
      if (this.status === 'montado') this.status = 'conectado';
      this.log(error
        ? `Не удалось запустить подключение диска: ${error.message}`
        : `Процесс подключения диска завершился${code === null ? '' : ` с кодом ${code}`}. Проверьте журнал и попробуйте подключить диск снова.`);
      this._emit();
    };
    this.miniaturas = new Miniaturas({ dir: dataDir, index: this.index, letra: () => (this.mounter.mode === 'rclone' ? this.mounter.letter : null), log: this.log, onChange: () => this._emit() });
    this.user = null;
    this.status = this.config.session && this._api() ? 'reconectando' : 'desconectado';
    this._backupTimer = null;
    this._backingUp = false;
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); };
    this.pastas = new Pastas(this);
  }

  partSize() {
    return this.user && this.user.premium ? PART_SIZE_PREMIUM : PART_SIZE_STD;
  }

  async refreshLetters() { this._letters = await freeLetters(this.mounter.letter); this._emit(); return this._letters; }

  _emit() { clearTimeout(this._emitT); this._emitT = setTimeout(() => this.onState(this.state()), 100); }

  state() {
    const s = this.index.stats();
    const speed = this.server ? this.server.transferSummary() : { downBps: 0, upBps: 0 };
    const proxy = this.config.proxy || { enabled: false, type: 'socks5', host: '', port: '' };
    return {
      status: this.status,
      semRede: !!this._semRede,
      user: this.user,
      hasApi: !!this._api(),
      customApi: !!(this.config.apiId && this.config.apiHash),
      customApiId: this.config.apiId ? String(this.config.apiId) : '',
      proxy: { enabled: !!proxy.enabled, type: proxy.type || 'socks5', host: proxy.host || '', port: proxy.port || '' },
      phone: this._phone || '',
      qr: this.qr,
      channel: this.config.channel ? { title: this.config.channel.title } : null,
      syncSetupPending: this.config.syncSetupComplete !== true,
      mounted: this.mounter.letter ? { letter: this.mounter.letter, mode: this.mounter.mode, readOnly: !!this.mounter.readOnly } : null,
      readOnly: !!this.config.readOnly,
      bwLimitMBps: Number(this.config.bwLimitMBps) || 0,
      letter: this.config.letter || 'T',
      cacheSizeGB: this.config.cacheSizeGB || 10,
      freeLetters: this._letters || [],
      winfsp: winfspInstalled(),
      rclone: this.mounter.hasRclone(),
      stats: s,
      speed,
      activity: this._atividadeVisivel(),
      transferQueue: this.server ? this.server.transferQueue.state() : [],
      vault: this._vaultInfo(),
      trash: {
        days: Number(this.config.trashDays) || 30,
        ...this.lixeira.resumo(),
      },
      backups: this.backups.estado(),
      log: this.logLines.slice(-100),
      dataDir: this.dataDir,
      sync: this._syncInfo(),
      previas: this.tg && this.tg.previas ? this.tg.previas.info() : null,
      miniaturas: { ...this.miniaturas.info(), ligado: this.config.miniaturas !== false },
    };
  }

  _vaultInfo() {
    const configured = !!this.index.meta.vault;
    const unlocked = !!this._vaultKey;
    let files = 0, bytes = 0;
    if (unlocked) {
      for (const n of this.index.nodes.values()) {
        if (n.type === 'file' && dentroDoCofre(n.path)) { files++; bytes += n.size || 0; }
      }
    }
    return {
      configured,
      unlocked,
      autoUnlock: !!this.config.vaultKey,
      root: VAULT_ROOT,
      files,
      bytes,
    };
  }

  _atividadeVisivel() {
    if (!this.server) return [];
    const mini = this.miniaturas.atual ? this.miniaturas.atual.split('/').pop() : null;
    return [...this.server.active.values()]
      .filter((a) => a.type !== 'baixando' || a.name !== mini)
      .map(({ id, type, name, done, total, speedBps, etaSec, previewPath, previewId }) => ({
        id, type, name, done, total, speedBps: speedBps || 0, etaSec, previewPath, previewId,
      }));
  }

  _proxyAtual() {
    if (!this.config.proxy || !this.config.proxy.enabled) return null;
    return {
      ...this.config.proxy,
      pass: this.config.proxyPass || '',
      secret: this.config.proxySecret || this.config.proxy.secret || '',
    };
  }

  _createClient(session, proxy = this._proxyAtual()) {
    const k = this._api();
    if (!k) throw new Error('Ключ Telegram API не настроен.');
    return new TelegramStorage({
      apiId: k.apiId,
      apiHash: k.apiHash,
      session: session === undefined ? this.config.session : session,
      proxy,
      log: this.log,
      cacheDir: path.join(this.dataDir, 'previas'),
    });
  }

  _newClient(session) {
    if (this.tg) this.tg.disconnect();
    this.tg = this._createClient(session);
  }

  _api() {
    if (this.config.apiId && this.config.apiHash) return { apiId: this.config.apiId, apiHash: this.config.apiHash };
    return lerChaveEmbutida();
  }

  atualizarChaveApi() {
    this.log(this.config.apiId && this.config.apiHash ? `Установлен свой ключ Telegram API (ID: ${this.config.apiId}).` : 'Используется встроенный ключ Telegram API.');
    this._reiniciarConexaoLogin();
  }

  async salvarProxy(dados) {
    let proxy;
    let proxyPass = this.config.proxyPass || '';
    let proxySecret = this.config.proxySecret || this.config.proxy?.secret || '';
    if (dados && dados.link) {
      const parsed = interpretarLinkProxy(dados.link);
      proxy = { enabled: true, type: parsed.type, host: parsed.host, port: parsed.port, user: parsed.user };
      proxyPass = parsed.pass || '';
      proxySecret = parsed.secret || '';
    } else if (!dados || !dados.enabled) {
      proxy = { ...(this.config.proxy || {}), enabled: false };
    } else {
      const host = String(dados.host || '').trim();
      const port = Number(dados.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Укажите корректные адрес сервера и порт прокси (1–65535).');
      }
      const type = dados.type || 'socks5';
      if (!['socks4', 'socks5', 'mtproto', 'http', 'https', 'webproxy'].includes(type)) {
        throw new Error('Выберите поддерживаемый тип прокси.');
      }
      if (type === 'webproxy' && port !== 443) {
        throw new Error('Web Proxy подключается через TLS-порт 443.');
      }
      if (['mtproto', 'webproxy'].includes(type) && !String(dados.secret || '').trim()) {
        throw new Error(type === 'webproxy' ? 'Для Web Proxy укажите секрет relay-сервера.' : 'Для MTProto-прокси укажите Secret.');
      }
      proxy = {
        enabled: true,
        type,
        host,
        port: type === 'webproxy' ? (port || 443) : port,
        user: String(dados.user || '').trim(),
      };
      proxySecret = String(dados.secret || '').trim();
      if (dados.pass !== undefined && dados.pass !== '') proxyPass = String(dados.pass);
      else if (!dados.user) proxyPass = '';
    }

    if (this.status === 'conectado' || this.status === 'montado') {
      const oldClient = this.tg;
      const candidate = this._createClient(this.config.session, proxy.enabled ? { ...proxy, pass: proxyPass, secret: proxySecret } : null);
      try {
        await comTempo(candidate.connect(), 20000);
        if (!(await comTempo(candidate.sessaoValida(), 20000))) {
          throw new Error('Сохранённая Telegram-сессия недействительна. Войдите в аккаунт заново.');
        }
        const user = await comTempo(candidate.me(), 20000);
        if (this.user?.id && user.id !== this.user.id) {
          throw new Error('Прокси подключил другой Telegram-аккаунт. Настройки не изменены.');
        }
        const channel = await comTempo(candidate.ensureChannel(this.config.channel), 60000);
        this.config.proxy = proxy;
        this.config.proxyPass = proxyPass;
        this.config.proxySecret = proxySecret;
        this.config.session = candidate.sessionString();
        this.config.channel = { id: channel.id, hash: channel.hash, title: channel.title || this.config.channel?.title || 'ТелегаДиск' };
        this.saveConfig(this.config);
        this.tg = candidate;
        this.user = user;
        if (this.server) this.server.storage = candidate;
        if (oldClient) await oldClient.disconnect().catch((error) => this.log('Не удалось закрыть старое соединение Telegram:', error.message));
        this.log('Прокси проверен: Telegram подключён, сессия и канал хранилища восстановлены.');
      } catch (e) {
        await candidate.disconnect().catch(() => {});
        this.log('Не удалось подключиться через новые настройки прокси; прежнее соединение оставлено без изменений:', e.message);
        throw new Error(`Прокси не подключён к Telegram: ${e.message}`);
      }
    } else {
      this.config.proxy = proxy;
      this.config.proxyPass = proxyPass;
      this.config.proxySecret = proxySecret;
      this.saveConfig(this.config);
      this._reiniciarConexaoLogin();
    }
    this.log(proxy.enabled ? `Прокси настроен (${proxy.type.toUpperCase()} ${proxy.host}:${proxy.port}).` : 'Прокси отключён.');
    this._emit();
    return this.state().proxy;
  }

  transferRetry(id) {
    if (!this.server) throw new Error('Сначала войдите в аккаунт Telegram.');
    return this.server.transferQueue.retry(id);
  }

  transferCancel(id) {
    if (!this.server) throw new Error('Сначала войдите в аккаунт Telegram.');
    return this.server.transferQueue.cancel(id);
  }

  transferRemove(id) {
    if (!this.server) throw new Error('Сначала войдите в аккаунт Telegram.');
    return this.server.transferQueue.remove(id);
  }

  async _previewTelegramParts(name, parts, size) {
    const ext = path.extname(name).toLowerCase();
    const mime = PREVIEW_MIME[ext];
    if (!Array.isArray(parts) || parts.length !== 1 || parts[0].enc || !this.tg) return null;
    if (mime && Number.isSafeInteger(size) && size > 0 && size <= PREVIEW_MAX_BYTES) {
      const chunks = [];
      let total = 0;
      for await (const chunk of this.tg.readRange(parts[0], 0, size - 1)) {
        total += chunk.length;
        if (total > PREVIEW_MAX_BYTES) return null;
        chunks.push(chunk);
      }
      if (total === size) return `data:${mime};base64,${Buffer.concat(chunks).toString('base64')}`;
    }

    if (!/\.(mp4|mkv|mov|avi|wmv|webm|m4v|3gp)$/i.test(ext) && (!mime || size <= PREVIEW_MAX_BYTES)) return null;
    const thumbnail = await this.tg.previewPart(parts[0]);
    if (!thumbnail) return null;
    return `data:image/jpeg;base64,${thumbnail.toString('base64')}`;
  }

  async previewPath(filePath) {
    const node = this.index.get(filePath);
    if (!node || node.type !== 'file' || dentroDoCofre(node.path)) return null;
    return this._previewTelegramParts(node.path, node.parts, node.size);
  }

  async previewTrash(id) {
    const item = this.lixeira.itens().find((entry) => entry.id === id);
    if (!item) return null;
    return this._previewTelegramParts(item.name, item.parts, item.size);
  }

  async previewTransfer(id) {
    const job = this.server?.transferQueue.jobs.get(id);
    if (!job || !Array.isArray(job.files) || job.files.length !== 1) return null;
    const ext = path.extname(job.name).toLowerCase();
    const mime = PREVIEW_MIME[ext] || PREVIEW_VIDEO_MIME[ext];
    if (!mime) return null;
    try {
      const st = fs.statSync(job.files[0]);
      if (st.size <= 0 || st.size > PREVIEW_MAX_BYTES) return null;
      const data = fs.readFileSync(job.files[0]);
      return `data:${mime};base64,${data.toString('base64')}`;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  listVersions(p) {
    if (!this.index.get(p)) throw new Error('Файл не найден в индексе.');
    return this.index.listVersions(p);
  }

  async restoreVersion(p, id) {
    const node = this.index.get(p);
    if (!node || node.type !== 'file') throw new Error('Файл не найден в индексе.');
    const previous = this.index.restoreVersion(p, id);
    await this.apagarOrfas(previous);
    this.log(`Восстановлена версия файла: ${p}`);
    this._emit();
    return true;
  }

  async diagnosticar() {
    const checks = [];
    checks.push({
      key: 'telegram',
      status: this.tg && this.tg.peer && this.user ? 'ok' : 'error',
      message: this.tg && this.tg.peer && this.user ? `Telegram подключён: ${this.user.name || this.user.phone || 'аккаунт активен'}` : 'Нет активного подключения к Telegram.',
    });

    const proxy = this._proxyAtual();
    checks.push({
      key: 'proxy',
      status: proxy ? 'warning' : 'ok',
      message: proxy ? `Настроен ${proxy.type.toUpperCase()} прокси ${proxy.host}:${proxy.port}; проверка ожидает ответа Telegram.` : 'Прокси отключён.',
    });

    if (this.tg && this.tg.peer) {
      try {
        await comTempo(this.tg.me(), 15000);
        checks[0].status = 'ok';
        checks[0].message = 'Telegram отвечает на запрос.';
        checks[1].status = 'ok';
        if (proxy) checks[1].message = `Подключение через ${proxy.type.toUpperCase()} прокси успешно.`;
      } catch (error) {
        checks[0].status = 'error';
        checks[0].message = `Telegram не отвечает: ${error.message}`;
        if (proxy) {
          checks[1].status = 'warning';
          checks[1].message = `Не удалось подтвердить соединение через прокси: ${error.message}`;
        }
      }
      try {
        const channel = this.config.channel;
        const reachable = channel && await comTempo(this.tg.canalExiste({ type: 'channel', id: channel.id, hash: channel.hash }), 15000);
        checks.push({
          key: 'channel',
          status: reachable ? 'ok' : 'error',
          message: reachable ? `Канал хранилища «${channel.title || 'ТелегаДиск'}» доступен.` : 'Канал хранилища недоступен. Проверьте права доступа и сохранённый аккаунт.',
        });
      } catch (error) {
        checks.push({ key: 'channel', status: 'error', message: `Не удалось проверить канал: ${error.message}` });
      }
    } else {
      checks.push({ key: 'channel', status: 'warning', message: 'Войдите в Telegram, чтобы проверить канал хранилища.' });
    }

    checks.push({
      key: 'mount',
      status: this.mounter.letter ? 'ok' : 'warning',
      message: this.mounter.letter ? `Диск подключён как ${this.mounter.letter}:.` : this.mounter.hasRclone() && winfspInstalled() ? 'rclone и WinFsp доступны; диск пока не подключён.' : 'Для полного режима установите WinFsp и положите rclone.exe в vendor/.',
    });

    try {
      const st = await fs.promises.statfs(this.dataDir);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      checks.push({
        key: 'cache',
        status: freeBytes < 1024 ** 3 ? 'warning' : 'ok',
        message: `Свободно на диске с кэшем: ${(freeBytes / 1024 ** 3).toFixed(1)} ГБ.`,
      });
    } catch (error) {
      checks.push({ key: 'cache', status: 'warning', message: `Не удалось измерить свободное место кэша: ${error.message}` });
    }

    const queue = this.server ? this.server.transferQueue.state() : [];
    const unfinished = queue.filter((job) => ['queued', 'uploading', 'failed', 'cancelled'].includes(job.status));
    checks.push({
      key: 'transfers',
      status: unfinished.length ? 'warning' : 'ok',
      message: unfinished.length ? `В очереди передач: ${unfinished.length}; проверьте ошибки и повторите неудачные.` : 'Нет ожидающих или прерванных передач.',
    });
    return { checkedAt: Date.now(), checks };
  }

  _reiniciarConexaoLogin() {
    if (this.status === 'aguardando-qr' || this.status === 'desconectado' || this.status === 'reconectando') {
      this.cancelQr();
      if (this._acordar) this._acordar();
      if (this.tg) { this.tg.disconnect(); this.tg = null; }
      this.status = 'desconectado';
      this._emit();
    } else {
      this._emit();
    }
  }

  // ---------- Сейф AES-256-GCM ----------
  configurarCofre(password, lembrar) {
    if (this.index.meta.vault) throw new Error('Сейф уже настроен. Используйте мастер-пароль для разблокировки.');
    const { meta, key, keyHex } = criarCofre(password);
    this.index.meta.vault = meta;
    this._vaultKey = key;
    this.index.unlockVaultNodes(key);
    if (lembrar) this.config.vaultKey = keyHex; else delete this.config.vaultKey;
    this.saveConfig(this.config);
    this.index.changed();
    this.log('Создан и разблокирован зашифрованный Сейф (/Сейф, AES-256-GCM).');
    this._emit();
    return this._vaultInfo();
  }

  destrancarCofre(password, lembrar) {
    const key = abrirCofre(password, this.index.meta.vault);
    this._vaultKey = key;
    this.index.unlockVaultNodes(key);
    if (lembrar) this.config.vaultKey = key.toString('hex');
    else if (lembrar === false) delete this.config.vaultKey;
    this.saveConfig(this.config);
    this.log('Сейф (/Сейф) разблокирован.');
    this._emit();
    return this._vaultInfo();
  }

  trancarCofre(esquecerChave) {
    this.index.lockVaultNodes();
    this._vaultKey = null;
    if (esquecerChave) {
      delete this.config.vaultKey;
      this.saveConfig(this.config);
    }
    this.log('Сейф (/Сейф) заблокирован.');
    this._emit();
    return this._vaultInfo();
  }

  _tentarAutoDestrancarCofre() {
    if (!this.index.meta.vault || !this.config.vaultKey || this._vaultKey) return;
    const key = abrirComChaveHex(this.config.vaultKey, this.index.meta.vault);
    if (key) {
      this._vaultKey = key;
      this.index.unlockVaultNodes(key);
      this.log('Сейф (/Сейф) автоматически разблокирован через системное хранилище ключей Windows.');
    }
  }

  // ---------- Мгновенный поиск по индексу ----------
  pesquisar(consulta, filtroCat) {
    const q = String(consulta || '').trim().toLowerCase();
    const termos = q ? q.split(/\s+/).filter(Boolean) : [];
    const res = [];
    for (const n of this.index.nodes.values()) {
      if (n.path === '/') continue;
      if (filtroCat === 'Папки' && n.type !== 'dir') continue;
      if (filtroCat && filtroCat !== 'Все' && filtroCat !== 'Папки') {
        if (n.type !== 'file') continue;
        if (categoria(baseOf(n.path), '') !== filtroCat) continue;
      }
      if (termos.length) {
        const alvo = n.path.toLowerCase();
        if (!termos.every((t) => alvo.includes(t))) continue;
      }
      res.push({
        path: n.path,
        name: baseOf(n.path),
        parent: parentOf(n.path),
        type: n.type,
        size: n.size || 0,
        mtime: n.mtime || 0,
        inVault: dentroDoCofre(n.path),
      });
    }
    res.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    return res.slice(0, 150);
  }

  // ---------- Корзина ----------
  restaurarDaLixeira(id) {
    const r = this.lixeira.restaurar(id);
    this.log(`Восстановлен из Корзины: ${r.path}`);
    this._emit();
    return r;
  }

  _clearUnusedVersions(p) {
    if (!p || this.index.get(p) || this.lixeira.itens().some((item) => keyOf(item.path) === keyOf(p))) return [];
    return this.index.clearVersions(p);
  }

  async excluirDaLixeira(id) {
    const item = this.lixeira.itens().find((entry) => entry.id === id);
    const parts = this.lixeira.excluir(id);
    await this.apagarOrfas([...parts, ...(item ? this._clearUnusedVersions(item.path) : [])], true);
    this._emit();
    return true;
  }

  async esvaziarLixeira() {
    const paths = this.lixeira.itens().map((item) => item.path);
    const parts = this.lixeira.esvaziar();
    for (const p of paths) parts.push(...this._clearUnusedVersions(p));
    await this.apagarOrfas(parts, true);
    this.log('Корзина очищена.');
    this._emit();
    return true;
  }

  async _purgarLixeiraExpirada() {
    const dias = Number(this.config.trashDays) || 30;
    const limite = Date.now() - Math.max(1, dias) * 86400 * 1000;
    const paths = this.lixeira.itens().filter((item) => (item.deletedAt || 0) < limite).map((item) => item.path);
    const parts = this.lixeira.limparExpirados(dias);
    if (parts.length) {
      for (const p of paths) parts.push(...this._clearUnusedVersions(p));
      await this.apagarOrfas(parts);
      this.log(`Автоочистка Корзины: удалены файлы старше ${dias} дн.`);
    }
  }

  // ---------- Режим «Только чтение» и лимит скорости ----------
  async setReadOnly(ro) {
    const novo = !!ro;
    if (!!this.config.readOnly === novo) return this.state();
    this.config.readOnly = novo;
    this.saveConfig(this.config);
    this.log(novo ? 'Включён режим «Только чтение» (защита от перезаписи и шифровальщиков).' : 'Режим «Только чтение» отключён (разрешена запись).');
    if (this.mounter.letter) {
      const L = this.mounter.letter;
      await this.unmount();
      await this.mount(L);
    } else {
      this._emit();
    }
    return this.state();
  }

  setBwLimit(mbps) {
    const v = Math.max(0, Math.min(1000, Number(mbps) || 0));
    this.config.bwLimitMBps = v;
    this.saveConfig(this.config);
    this.log(v > 0 ? `Установлено ограничение скорости: ${v} МБ/с.` : 'Ограничение скорости снято.');
    this._emit();
  }

  // ---------- Авторизация ----------
  async startQr() {
    if (this._qrCancel) return;
    if (this.status === 'reconectando') return;
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg.connect();
      this.status = 'aguardando-qr';
      this._emit();
      const r = await this.tg.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 240, color: { dark: '#1a1a1a', light: '#ffffff' } });
        this.qr = { dataUrl, expires };
        this._emit();
      }, cancel);
      this.qr = null;
      if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
      await this._afterLogin();
      return r;
    } catch (e) {
      this.qr = null;
      if (e.cancelled) return { cancelled: true };
      if (this.status === 'aguardando-qr') this.status = 'desconectado';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr() {
    const c = this._qrCancel;
    if (!c) return;
    c.cancelled = true;
    if (c.wake) c.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'aguardando-qr') this.status = 'desconectado';
    this._emit();
  }

  async resume() {
    if (!this._api() || !this.config.session) {
      this.status = 'desconectado';
      this._emit();
      return false;
    }
    this.log('Подключение по сохранённой сессии...');
    this.status = 'reconectando';
    this._emit();
    for (let t = 0; this.status === 'reconectando'; t++) {
      try {
        this._newClient();
        await comTempo(this.tg.connect(), 25000);
        const r = await comTempo(this.tg.sessaoValida(), 25000);
        if (r === false) {
          this.log('Сессия была завершена в Telegram. Выполните вход заново.');
          this.config.session = ''; this.saveConfig(this.config);
          this.status = 'desconectado'; this._emit();
          return false;
        }
        if (this.status !== 'reconectando') return false;
        await this._afterLogin();
        return true;
      } catch (e) {
        if (this.status !== 'reconectando') return false;
        const seg = Math.min(5 * (t + 1), 30);
        this._semRede = true;
        this.log(`Нет связи с Telegram (${e.errorMessage || e.message}). Повтор через ${seg} с...`);
        this._emit();
        await new Promise((res) => { this._acordar = res; setTimeout(res, seg * 1000); });
      } finally { this._semRede = this.status === 'reconectando' && this._semRede; }
    }
    return false;
  }

  pararReconexao() {
    if (this.status !== 'reconectando') return;
    this.status = 'desconectado';
    if (this._acordar) this._acordar();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }

  async sendCode(phone) {
    phone = normalizaTelefone(phone);
    this.cancelQr();
    this._newClient('');
    await this.tg.connect();
    const r = await this.tg.sendCode(phone);
    this.status = 'aguardando-codigo';
    this.log('Код отправлен на', phone, r.viaApp ? '(в приложение Telegram)' : '(по SMS)');
    this._emit();
    return r;
  }

  async signIn(code) {
    const r = await this.tg.signIn(code);
    if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
    await this._afterLogin();
    return r;
  }

  async checkPassword(pw) {
    await this.tg.checkPassword(pw);
    await this._afterLogin();
    return { ok: true };
  }

  async _afterLogin() {
    this.qr = null;
    this.config.session = this.tg.sessionString();
    this.user = await comTempo(this.tg.me(), 30000);
    this.log('Выполнен вход как', this.user.name || this.user.phone, this.user.premium ? '(Telegram Premium — части до 4 ГБ)' : '');
    const ch = await comTempo(this.tg.ensureChannel(this.config.channel), 60000);
    if (ch.created) this.log('Создан приватный канал:', ch.title);
    else this.log('Используется канал:', ch.title || this.config.channel?.title);
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || this.config.channel?.title || 'ТелегаДиск' };
    this.saveConfig(this.config);
    await this._loadIndex(ch.created);
    this._tentarAutoDestrancarCofre();
    await this._purgarLixeiraExpirada().catch(() => {});
    this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    this._emit();
    if (this.onLoggedIn) this.onLoggedIn();
  }

  async _loadIndex(fresh) {
    const hasLocal = this.index.load();
    if (fresh) { if (!hasLocal) this.index.saveNow(); return; }
    try {
      const remoto = await this.tg.findLatestIndex(hasLocal ? this.config.lastBackupMsgId : null);
      if (remoto && !remoto.igual) {
        if (!hasLocal) {
          this.index.fromJSON(remoto.data);
          this.index.saveNow();
          this._gravarBase(remoto.data);
          this.config.lastBackupMsgId = remoto.msgId;
          this.saveConfig(this.config);
          this.log(`Индекс восстановлен из Telegram (файлов: ${this.index.stats().files}).`);
        } else this._aplicarRemoto(remoto);
      }
    } catch (e) { this.log('Не удалось прочитать индекс из канала:', e.message); }
    this.log(`Индекс: ${this.index.stats().files} файлов, ${this.index.stats().dirs} папок.`);
  }

  _arqBase() { return path.join(this.dataDir, 'indice-base.json'); }
  _lerBase() { try { return JSON.parse(fs.readFileSync(this._arqBase(), 'utf8')); } catch { return null; } }
  _gravarBase(json) { try { fs.writeFileSync(this._arqBase(), JSON.stringify(json)); } catch {} }

  _aplicarRemoto(remoto) {
    const { json, igualAoRemoto } = mesclarIndices(this._lerBase(), this.index.toJSON(), remoto.data);
    const antes = this.index.stats().files;
    this.index.fromJSON(json);
    this.index.saveNow();
    this._gravarBase(remoto.data);
    this.config.lastBackupMsgId = remoto.msgId;
    this.saveConfig(this.config);
    if (!igualAoRemoto) this.index.changed();
    const depois = this.index.stats().files;
    this.log(`Применены изменения с другого компьютера (${depois - antes >= 0 ? '+' : ''}${depois - antes} файлов).`);
    this._emit();
  }

  _serial(fn) {
    const r = (this._fila || Promise.resolve()).then(fn, fn);
    this._fila = r.catch(() => {});
    return r;
  }

  buscarMudancas() {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return false;
      const remoto = await this.tg.findLatestIndex(this.config.lastBackupMsgId);
      this._ultimaBusca = Date.now();
      if (!remoto || remoto.igual) { this._emit(); return false; }
      this._aplicarRemoto(remoto);
      return true;
    });
  }

  _syncInfo() {
    const sy = this.index.meta.sync || {};
    const chats = Object.values(sy.chats || {});
    return {
      rodando: !!this._sync, progresso: this._syncProg || null, ultimo: sy.ultimo || null,
      marcadas: chats.filter((c) => c.on).length, auto: this.config.syncAuto !== false, ultimaBusca: this._ultimaBusca || null,
      pastas: this.pastas.lista(), conflicts: (sy.conflicts || []).length, conflictItems: sy.conflicts || [],
    };
  }

  async listarConversas() {
    if (!this.tg) throw new Error('Сначала войдите в аккаунт Telegram.');
    const pastaIds = new Set(Object.values(this.index.meta.pastas || {}).map((e) => String(e.ref.id)));
    const lista = (await this.tg.listarConversas()).filter((c) => !(c.ref.type === 'channel' && pastaIds.has(String(c.ref.id))));
    const salvas = this.index.meta.sync?.chats;
    const destinations = this.index.meta.uploadMappings || {};
    for (const c of lista) {
      const s = salvas?.[c.key];
      c.on = this.config.syncSetupComplete !== true && s ? false : !!s?.on;
      c.jaSincronizada = !!(s && s.lastId);
      c.uploadPath = destinations[c.key] && !destinations[c.key].off ? destinations[c.key].path : null;
    }
    return lista;
  }

  listarMedia() {
    if (!this.tg || !this.server) throw new Error('Сначала войдите в аккаунт Telegram.');
    const chats = this.index.meta.sync?.chats || {};
    const media = [];
    const audio = new Set(['.mp3', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.flac']);
    const video = new Set(['.mp4', '.webm']);
    const image = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
    for (const node of this.index.nodes.values()) {
      if (node.type !== 'file' || dentroDoCofre(node.path)) continue;
      const ext = path.extname(node.path).toLowerCase();
      const type = audio.has(ext) ? 'audio' : video.has(ext) ? 'video' : image.has(ext) ? 'image' : null;
      if (!type) continue;
      const source = (node.parts || []).find((part) => part.chat);
      if (!source) continue;
      const ref = source.chat;
      const key = ref.type === 'self' ? 'self' : (ref.type === 'channel' ? 'c' : ref.type === 'chat' ? 'g' : 'u') + ref.id;
      const chat = chats[key];
      if (!chat?.on) continue;
      media.push({
        path: node.path,
        title: baseOf(node.path),
        folder: parentOf(node.path),
        chat: chat.title || 'Telegram',
        type,
        size: node.size || 0,
        mtime: node.mtime || 0,
      });
    }
    return media.sort((a, b) => a.title.localeCompare(b.title, 'ru', { sensitivity: 'base' }));
  }

  createMediaUrl(filePath) {
    const file = this.listarMedia().find((item) => item.path === filePath);
    if (!file) throw new Error('Медиафайл не найден среди выбранных чатов.');
    return this.server.createMediaUrl(filePath);
  }

  concluirConfiguracaoSync(conversas) {
    if (!Array.isArray(conversas)) throw new Error('Список чатов для синхронизации некорректен.');
    this.config.syncSetupComplete = true;
    this.saveConfig(this.config);
    this.salvarSync({ conversas });
    const selected = conversas.filter((c) => c && c.on).length;
    this._emit();
    return { selected };
  }

  configurarDestinoConversa(key, enabled) {
    return this.pastas.configurarDestinoConversa(key, !!enabled);
  }

  salvarSync({ conversas, auto }) {
    const meta = this.index.meta;
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of conversas || []) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = { ...(old || {}), key: c.key, title: c.title, kind: c.kind, ref: c.ref, on: !!c.on, at: Date.now() };
    }
    if (auto !== undefined) { this.config.syncAuto = !!auto; this.saveConfig(this.config); }
    this.index.changed();
    return this._syncInfo();
  }

  sincronizar() {
    if (this._sync) return this._sync;
    this._sync = (async () => {
      try {
        await this.buscarMudancas().catch((e) => this.log('Не удалось проверить изменения:', e.message));
        await this.cicloPastas(true).catch((e) => this.log('Папки-каналы:', e.errorMessage || e.message));
        const chats = Object.values(this.index.meta.sync?.chats || {}).filter((c) => c.on);
        if (!chats.length) { this.index.meta.sync = this.index.meta.sync || {}; this.index.meta.sync.ultimo = Date.now(); this.index.changed(); return 0; }
        this.log(`Синхронизация выбранных чатов (${chats.length})...`);
        this._emit();
        const n = await importarConversas(this.tg, this.index, chats, {
          log: this.log,
          progresso: (pr) => { this._syncProg = pr; this._emit(); },
          cancelado: () => this._parando,
        });
        this.index.meta.sync.ultimo = Date.now();
        this.index.changed();
        this.log(`Синхронизация завершена: добавлено новых файлов — ${n}.`);
        return n;
      } catch (e) {
        this.log('Ошибка синхронизации:', e.errorMessage || e.message);
        throw e;
      } finally { this._sync = null; this._syncProg = null; this._emit(); }
    })();
    return this._sync;
  }

  _iniciarTimers() {
    this._pararTimers();
    this._parando = false;
    this._tBusca = setInterval(() => { if (!this._sync) this.buscarMudancas().catch((e) => this.log('Ошибка проверки изменений:', e.message)); }, 60 * 1000);
    const auto = () => {
      if (this.config.syncSetupComplete === true && this.config.syncAuto !== false && this._syncInfo().marcadas) {
        this.sincronizar().catch(() => {});
      }
    };
    this._tSync = setInterval(auto, 15 * 60 * 1000);
    this._tSync1 = setTimeout(auto, 20 * 1000);
    const pastas = () => { if (!this._sync) this.cicloPastas(false).catch((e) => this.log('Папки-каналы:', e.errorMessage || e.message)); };
    this._tPastas = setInterval(pastas, 2 * 60 * 1000);
    this._tPastas1 = setTimeout(pastas, 10 * 1000);
    this._tBackupPastas = setInterval(() => { this.backups.cicloAutomatico().catch(() => {}); }, 5 * 60 * 1000);
    this._tBackupPastas1 = setTimeout(() => { this.backups.cicloAutomatico().catch(() => {}); }, 45 * 1000);
    this._tLixeira = setInterval(() => { this._purgarLixeiraExpirada().catch(() => {}); }, 60 * 60 * 1000);
    this._tDeleteRetry = setInterval(() => {
      if (this.server && this.index.meta.pendingDeletes?.length) {
        this.server._deleteOrphans([]).catch((e) => this.log('Ошибка повтора удаления сообщений:', e.message));
      }
    }, 5 * 60 * 1000);
  }

  cicloPastas(completo) {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return;
      const meta = this.index.meta;
      if (!meta.pastasMigradas) {
        for (const n of this.index.list('/')) if (n.type === 'dir') { const t = this.pastas.topo(n.path); if (t) this.pastas.pendentes.add(t); }
        meta.pastasMigradas = true;
        this.index.changed();
      }
      await this.pastas.processarPendentes();
      await this.pastas.detectar();
      await this.pastas.importar();
      if (completo) await this.pastas.verificarApagados();
      this._emit();
    });
  }

  reativarPasta(chave) {
    const e = this.pastas.reativar(chave);
    this.log(`Папка ${e.path} возвращена на диск (канал «${e.title}»).`);
    this.cicloPastas(false).catch(() => {});
    return this._syncInfo();
  }

  async apagarOrfas(partes, strict = false) {
    if (this.server && partes && partes.length) await this.server._deleteOrphans(partes, strict);
  }

  _pararTimers() {
    this._parando = true;
    clearInterval(this._tBusca); clearInterval(this._tSync); clearTimeout(this._tSync1);
    clearInterval(this._tPastas); clearTimeout(this._tPastas1);
    clearInterval(this._tBackupPastas); clearTimeout(this._tBackupPastas1);
    clearInterval(this._tLixeira); clearInterval(this._tDeleteRetry);
  }

  async _startServer() {
    if (this.server) {
      this.server.storage = this.tg;
      if (this.index.meta.pendingDeletes?.length) {
        await this.server._deleteOrphans([]).catch((e) => this.log('Ошибка повтора удаления сообщений:', e.message));
      }
      return;
    }
    this.token = crypto.randomBytes(24).toString('hex');
    const pa = this.pastas;
    this.server = new DriveServer({
      index: this.index,
      storage: this.tg,
      tmpDir: path.join(this.dataDir, 'temp'),
      token: this.token,
      log: this.log,
      onActivity: () => this._emit(),
      ganchos: {
        canalPara: (p) => pa.canalPara(p),
        legendaPara: (p, legenda) => pa.legendaPara(p, legenda),
        aoCriarPasta: (p) => pa.aoCriarPasta(p),
        aoMover: (a, b, c) => pa.aoMover(a, b, c),
        antesDeApagar: (p) => pa.antesDeApagar(p),
        aoListar: (arqs) => { if (this.tg) this.tg.preaquecer(arqs); this.miniaturas.priorizar(arqs); },
      },
      opcoes: {
        isReadOnly: () => !!this.config.readOnly,
        confirmDelete: this.confirmDelete,
        getVaultKey: () => this._vaultKey,
        hasVault: () => !!this.index.meta.vault,
        getPartSize: () => this.partSize(),
        getBwLimitMBps: () => Number(this.config.bwLimitMBps) || 0,
      },
    });
    await this.server.listen(0);
    this.log('Локальный сервер запущен на порту', this.server.port);
    if (this.index.meta.pendingDeletes?.length) {
      await this.server._deleteOrphans([]).catch((e) => this.log('Ошибка повтора удаления сообщений:', e.message));
    }
  }

  async mount(letter) {
    if (!this.server) throw new Error('Сначала войдите в аккаунт Telegram.');
    if (this.mounter.letter) return this.state();
    if (letter) { this.config.letter = letter; this.saveConfig(this.config); }
    else {
      const livres = await freeLetters();
      const pref = this.config.letter || 'T';
      if (!livres.includes(pref) && livres.length) { this.config.letter = livres.includes('T') ? 'T' : livres[livres.length - 1]; this.saveConfig(this.config); }
    }
    const r = await this.mounter.mount({
      letter: this.config.letter || 'T',
      port: this.server.port,
      token: this.token,
      label: 'ТелегаДиск',
      cacheSizeGB: this.config.cacheSizeGB,
      readOnly: !!this.config.readOnly,
      bwLimitMBps: Number(this.config.bwLimitMBps) || 0,
    });
    this.status = 'montado';
    if (r.mode === 'rclone' && this.config.miniaturas !== false) this.miniaturas.iniciar();
    this.log(`Диск ${r.letter}: подключён (${r.mode === 'rclone' ? 'полный режим' : 'базовый режим Windows'}${r.readOnly ? ', только чтение' : ''}).`);
    this._emit();
    return this.state();
  }

  async unmount() {
    this.miniaturas.parar();
    await this.mounter.unmount();
    if (this.status === 'montado') this.status = 'conectado';
    this.log('Диск отключён.');
    this._emit();
  }

  async limparPrevias() {
    if (this.tg && this.tg.previas) await this.tg.previas.limpar();
    this.log('Кэш предзагрузки очищен.');
    this._emit();
  }

  setMiniaturas(ligado) {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    else if (this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
    this._emit();
  }

  setCacheSize(gb) {
    this.config.cacheSizeGB = Math.max(1, Math.min(500, Number(gb) || 10));
    this.saveConfig(this.config);
    this._emit();
  }

  _scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Ошибка резервного сохранения индекса:', e.message)), 30000);
  }

  backupNow() {
    if (!this.tg || !this.tg.peer || this._backingUp) return Promise.resolve();
    this._backingUp = true;
    return this._serial(async () => {
      try {
        const remoto = await this.tg.findLatestIndex(this.config.lastBackupMsgId);
        if (remoto && !remoto.igual) this._aplicarRemoto(remoto);
      } catch (e) { this.log('Не удалось сверить индекс в канале:', e.message); }
      const old = this.config.lastBackupMsgId;
      const json = this.index.toJSON();
      const id = await this.tg.backupIndex(json, path.join(this.dataDir, 'temp'));
      clearTimeout(this._backupTimer); this._backupTimer = null;
      this.config.lastBackupMsgId = id;
      this.saveConfig(this.config);
      this._gravarBase(json);
      if (old && old !== id) {
        try {
          await this.tg.unpinMessage(old);
          await this.tg.deleteMessages([old]);
        } catch (e) {
          this.log('Не удалось удалить старую копию индекса из Telegram:', e.message);
        }
      }
      this.log('Индекс сохранён в Telegram (ревизия', this.index.rev + ').');
    }).finally(() => { this._backingUp = false; });
  }

  async logout() {
    await this.shutdown();
    if (this.tg) { await this.tg.connect().catch(() => {}); await this.tg.logout(); await this.tg.disconnect(); }
    this.config.session = ''; this.config.channel = null; this.config.lastBackupMsgId = null;
    this.config.syncSetupComplete = false;
    delete this.config.vaultKey;
    this.saveConfig(this.config);
    try { fs.rmSync(path.join(this.dataDir, 'indice.json'), { force: true }); } catch {}
    try { fs.rmSync(this._arqBase(), { force: true }); } catch {}
    for (const sub of ['cache', 'temp', 'previas']) {
      try { fs.rmSync(path.join(this.dataDir, sub), { recursive: true, force: true }); } catch {}
    }
    for (const lf of ['telegadisk.log', 'telegadisk.log.1']) {
      try { fs.rmSync(path.join(this.dataDir, lf), { force: true }); } catch {}
    }
    this.logLines = [];
    this._vaultKey = null;
    this.index.vaultKey = null;
    this.index._reset();
    this.user = null; this.status = 'desconectado';
    this._emit();
  }

  async shutdown() {
    this._pararTimers();
    this.backups.cancelar();
    this.miniaturas.parar();
    if (this.server) this.server.transferQueue.pause();
    await this.mounter.unmount().catch(() => {});
    if (this.index.rev && this._backupTimer) { clearTimeout(this._backupTimer); this._backupTimer = null; await this.backupNow().catch(() => {}); }
    try { this.index.saveNow(); } catch {}
    if (this.server) { await this.server.close(); this.server = null; }
    if (this.status === 'montado') this.status = 'conectado';
  }
}

module.exports = { Engine, normalizaTelefone };
