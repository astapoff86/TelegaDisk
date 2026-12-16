'use strict';
// Индекс диска: дерево папок и файлов -> ссылки на сообщения в Telegram.
// Поддерживает прозрачное шифрование метаданных папки «/Сейф» (AES-256-GCM) и учёт ссылок Корзины.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { VAULT_ROOT, dentroDoCofre, cifrarJson, decifrarJson } = require('./crypto-vault');

function norm(p) {
  p = String(p || '/').replace(/\\/g, '/');
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}
const keyOf = (p) => norm(p).toLowerCase();
const parentOf = (p) => { const n = norm(p); const i = n.lastIndexOf('/'); return i <= 0 ? '/' : n.slice(0, i); };
const baseOf = (p) => { const n = norm(p); return n.slice(n.lastIndexOf('/') + 1); };
const tagParte = (pt) => (pt.chat ? (pt.chat.type === 'self' ? 'self' : (pt.chat.type === 'channel' ? 'c' : pt.chat.type === 'chat' ? 'g' : 'u') + pt.chat.id) + ':' + pt.msgId : 'tdc:' + pt.msgId);
const versionId = (node) => node.versionId || `${node.savedAt || node.mtime}-${node.size}-${crypto.createHash('sha1').update(JSON.stringify(node.parts || [])).digest('hex').slice(0, 8)}`;

class IndexStore {
  constructor(file) {
    this.file = file;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this.onChange = null;
    this._saveTimer = null;
    this.vaultKey = null; // Buffer(32) когда Сейф разблокирован
    this._reset();
  }

  _reset() {
    this.nodes.clear(); this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.fromJSON(data);
      return true;
    } catch { return false; }
  }

  fromJSON(data) {
    this._reset();
    this.rev = data.rev || 0;
    this.meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
    const list = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
    for (const n of list) {
      if (n.path === '/') continue;
      if (dentroDoCofre(n.path) && keyOf(n.path) !== keyOf(VAULT_ROOT)) continue;
      this._insert(n);
    }
    if (this.meta.vault) this.mkdirp(VAULT_ROOT, true);
    if (this.vaultKey && this.meta.vaultNodesEnc) {
      try {
        const dec = decifrarJson(this.vaultKey, this.meta.vaultNodesEnc);
        for (const n of (dec || []).sort((a, b) => a.path.length - b.path.length)) {
          if (dentroDoCofre(n.path) && keyOf(n.path) !== keyOf(VAULT_ROOT)) this._insert(n);
        }
      } catch {}
    }
  }

  _syncVaultMeta() {
    if (!this.vaultKey || !this.meta.vault) return;
    const vaultNodes = [];
    const vaultTags = new Set();
    for (const n of this.nodes.values()) {
      if (dentroDoCofre(n.path) && keyOf(n.path) !== keyOf(VAULT_ROOT)) {
        vaultNodes.push(n);
        if (n.type === 'file') for (const pt of n.parts || []) vaultTags.add(tagParte(pt));
      }
    }
    this.meta.vaultNodesEnc = cifrarJson(this.vaultKey, vaultNodes);
    const vaultVersions = this._vaultVersionMap();
    for (const versions of Object.values(vaultVersions)) {
      for (const n of versions) for (const pt of n.parts || []) vaultTags.add(tagParte(pt));
    }
    this.meta.vaultVersionsEnc = cifrarJson(this.vaultKey, vaultVersions);
    this.meta.vaultUsedTags = [...vaultTags];
  }

  _vaultVersionMap() {
    if (!this.vaultKey || !this.meta.vaultVersionsEnc) return {};
    try { return decifrarJson(this.vaultKey, this.meta.vaultVersionsEnc) || {}; } catch { return {}; }
  }

  _versionMap(p) {
    if (dentroDoCofre(p)) {
      if (!this.vaultKey) throw Object.assign(new Error('Сейф заблокирован.'), { code: 'ELOCKED' });
      return this._vaultVersionMap();
    }
    if (!this.meta.versions || typeof this.meta.versions !== 'object') this.meta.versions = {};
    return this.meta.versions;
  }

  _saveVersionMap(p, versions) {
    if (dentroDoCofre(p)) {
      this.meta.vaultVersionsEnc = cifrarJson(this.vaultKey, versions);
      this._syncVaultMeta();
    } else {
      this.meta.versions = versions;
    }
  }

  drainExpiredVersionParts() {
    const parts = this._expiredVersionParts || [];
    this._expiredVersionParts = [];
    return parts;
  }

  listVersions(p) {
    const versions = this._versionMap(p)[keyOf(p)] || [];
    return versions.map((node) => ({ id: versionId(node), mtime: node.mtime, size: node.size }));
  }

  clearVersions(p) {
    const versions = this._versionMap(p);
    const key = keyOf(p);
    const history = versions[key] || [];
    if (!history.length) return [];
    delete versions[key];
    this._saveVersionMap(p, versions);
    return history.flatMap((node) => node.parts || []);
  }

  updateVersionPaths({ remove = [], move = [] }) {
    const stores = new Map();
    const getStore = (p) => {
      const vault = dentroDoCofre(p);
      const id = vault ? 'vault' : 'public';
      if (!stores.has(id)) stores.set(id, { path: p, versions: this._versionMap(p) });
      return stores.get(id).versions;
    };
    const released = [];
    for (const p of remove) {
      const versions = getStore(p);
      const key = keyOf(p);
      for (const item of versions[key] || []) released.push(...(item.parts || []));
      delete versions[key];
    }
    for (const { from, to } of move) {
      if (keyOf(from) === keyOf(to)) continue;
      const sourceVersions = getStore(from);
      const history = sourceVersions[keyOf(from)];
      if (!history) continue;
      delete sourceVersions[keyOf(from)];
      const destinationVersions = getStore(to);
      for (const item of destinationVersions[keyOf(to)] || []) released.push(...(item.parts || []));
      destinationVersions[keyOf(to)] = history;
    }
    for (const { path: p, versions } of stores.values()) this._saveVersionMap(p, versions);
    return released;
  }

  unlockVaultNodes(key) {
    this.vaultKey = key;
    this.mkdirp(VAULT_ROOT, true);
    if (this.meta.vaultNodesEnc) {
      const dec = decifrarJson(key, this.meta.vaultNodesEnc);
      for (const n of (dec || []).sort((a, b) => a.path.length - b.path.length)) {
        if (dentroDoCofre(n.path) && keyOf(n.path) !== keyOf(VAULT_ROOT)) this._insert(n);
      }
    }
  }

  lockVaultNodes() {
    if (this.vaultKey) this._syncVaultMeta();
    this.vaultKey = null;
    const vk = keyOf(VAULT_ROOT);
    const remover = [];
    for (const k of this.nodes.keys()) {
      if (k.startsWith(vk + '/')) remover.push(k);
    }
    for (const k of remover) {
      this.nodes.delete(k);
      this.children.delete(k);
    }
    if (this.children.has(vk)) this.children.set(vk, new Set());
    this.saveNow();
  }

  toJSON() {
    if (this.vaultKey) this._syncVaultMeta();
    const publicNodes = [...this.nodes.values()].filter((n) => !(dentroDoCofre(n.path) && keyOf(n.path) !== keyOf(VAULT_ROOT)));
    return { app: 'telegadisk', version: 1, rev: this.rev, savedAt: Date.now(), nodes: publicNodes, meta: this.meta };
  }

  _insert(node) {
    const k = keyOf(node.path);
    const pk = keyOf(parentOf(node.path));
    if (!this.nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this.nodes.set(k, node);
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 500);
    if (this.onChange) this.onChange();
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.toJSON()));
    fs.renameSync(tmp, this.file);
  }

  get(p) { return this.nodes.get(keyOf(p)) || null; }

  list(p) {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this.nodes.get(k)).filter(Boolean);
  }

  mkdirp(p, silent) {
    const n = norm(p);
    if (n === '/') return this.nodes.get('/');
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('Файл с таким именем уже существует'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    if (!silent) this.changed(); else this.rev++;
    return node;
  }

  mkdir(p) {
    const n = norm(p);
    if (this.get(n)) throw Object.assign(new Error('Уже существует'), { code: 'EEXIST' });
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Родительская папка не найдена'), { code: 'ENOENT' });
    const node = this.mkdirp(n, true);
    this.changed();
    return node;
  }

  putFile(p, { size, parts, mtime }) {
    const n = norm(p);
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Родительская папка не найдена'), { code: 'ENOENT' });
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('Это папка, а не файл'), { code: 'EISDIR' });
    const now = Date.now();
    const node = { path: old ? old.path : n, type: 'file', size, parts, mtime: mtime || now, ctime: old ? old.ctime : now };
    if (old && (old.size !== size || JSON.stringify(old.parts || []) !== JSON.stringify(parts || []))) {
      const versions = this._versionMap(n);
      const history = versions[keyOf(n)] || [];
      history.unshift({ ...old, savedAt: now, versionId: `${now}-${old.size}-${crypto.randomBytes(4).toString('hex')}` });
      while (history.length > 10) {
        const expired = history.pop();
        this._expiredVersionParts = [...(this._expiredVersionParts || []), ...(expired.parts || [])];
      }
      versions[keyOf(n)] = history;
      this._saveVersionMap(n, versions);
    }
    if (old) this.nodes.set(keyOf(n), node); else this._insert(node);
    this.changed();
    return old ? old.parts || [] : [];
  }

  restoreVersion(p, id) {
    const n = norm(p);
    const versions = this._versionMap(n);
    const history = versions[keyOf(n)] || [];
    const index = history.findIndex((item) => versionId(item) === String(id));
    if (index < 0) throw Object.assign(new Error('Выбранная версия не найдена.'), { code: 'ENOENT' });
    const [selected] = history.splice(index, 1);
    versions[keyOf(n)] = history;
    this._saveVersionMap(n, versions);
    return this.putFile(n, { size: selected.size, parts: selected.parts, mtime: selected.mtime });
  }

  /** Собирает все файловые узлы внутри указанного пути (перед удалением в Корзину). */
  collectFiles(p) {
    const k = keyOf(p);
    const out = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      if (nd.type === 'dir') for (const c of this.children.get(key) || []) walk(c);
      else out.push(JSON.parse(JSON.stringify(nd)));
    };
    walk(k);
    return out;
  }

  remove(p) {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('Нельзя удалить корневую папку'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('Не найдено'), { code: 'ENOENT' });
    const removed = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
      else removed.push(...(nd.parts || []));
      this.nodes.delete(key);
      this.children.delete(key);
    };
    walk(k);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    if (this.vaultKey) this._syncVaultMeta();
    this.changed();
    return removed;
  }

  move(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Исходный объект не найден'), { code: 'ENOENT' });
    const dst = norm(to);
    if (keyOf(dst) === keyOf(from) && src.path === dst) return [];
    if ((keyOf(dst) + '/').startsWith(keyOf(from) + '/') && keyOf(dst) !== keyOf(from)) {
      throw Object.assign(new Error('Нельзя переместить папку внутрь самой себя'), { code: 'EINVAL' });
    }
    const parent = this.get(parentOf(dst));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Целевая папка не найдена'), { code: 'ENOENT' });
    let removed = [];
    const existing = this.get(dst);
    const destinationFiles = existing && keyOf(dst) !== keyOf(from) ? this.collectFiles(dst) : [];
    const sourceFiles = this.collectFiles(from);
    if (existing && keyOf(dst) !== keyOf(from)) {
      if (!overwrite) throw Object.assign(new Error('Целевой объект уже существует'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      items.push(nd);
      if (nd.type === 'dir') for (const c of this.children.get(key) || []) walk(c);
    };
    const srcKey = keyOf(from);
    walk(srcKey);
    const srcPath = src.path;
    for (const nd of items) { this.nodes.delete(keyOf(nd.path)); this.children.delete(keyOf(nd.path)); }
    this.children.get(keyOf(parentOf(srcPath)))?.delete(srcKey);
    for (const nd of items) {
      nd.path = dst + nd.path.slice(srcPath.length);
      this._insert(nd);
    }
    removed.push(...this.updateVersionPaths({
      remove: destinationFiles.map((node) => node.path),
      move: sourceFiles.map((node) => ({ from: node.path, to: dst + node.path.slice(srcPath.length) })),
    }));
    if (this.vaultKey) this._syncVaultMeta();
    this.changed();
    return removed;
  }

  copy(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Исходный объект не найден'), { code: 'ENOENT' });
    const dst = norm(to);
    if (keyOf(src.path) === keyOf(dst)) return [];
    let removed = [];
    const destinationFiles = this.get(dst) ? this.collectFiles(dst) : [];
    if (this.get(dst)) {
      if (!overwrite) throw Object.assign(new Error('Целевой объект уже существует'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const srcPath = src.path;
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      items.push(nd);
      if (nd.type === 'dir') for (const c of this.children.get(key) || []) walk(c);
    };
    walk(keyOf(from));
    for (const nd of items) {
      const copy = JSON.parse(JSON.stringify(nd));
      copy.path = dst + nd.path.slice(srcPath.length);
      this._insert(copy);
    }
    removed.push(...this.updateVersionPaths({ remove: destinationFiles.map((node) => node.path) }));
    if (this.vaultKey) this._syncVaultMeta();
    this.changed();
    return removed;
  }

  /** Все используемые части (включая элементы в Корзине и заблокированном Сейфе). */
  usedTags() {
    const s = new Set();
    for (const n of this.nodes.values()) {
      if (n.type === 'file') for (const pt of n.parts || []) s.add(tagParte(pt));
    }
    for (const it of this.meta.trash || []) {
      for (const pt of it.parts || []) s.add(tagParte(pt));
    }
    for (const versions of Object.values(this.meta.versions || {})) {
      for (const n of versions) for (const pt of n.parts || []) s.add(tagParte(pt));
    }
    for (const tag of this.meta.vaultUsedTags || []) s.add(tag);
    return s;
  }

  stats() {
    let files = 0, dirs = 0, bytes = 0;
    for (const n of this.nodes.values()) {
      if (n.type === 'file') { files++; bytes += n.size || 0; } else dirs++;
    }
    return { files, dirs: Math.max(0, dirs - 1), bytes };
  }
}

module.exports = { IndexStore, norm, keyOf, parentOf, baseOf, tagParte };
