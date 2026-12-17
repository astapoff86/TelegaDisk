'use strict';
// Папки корня диска = приватные каналы Telegram (кроме /Telegram и зашифрованного /Сейф).
const path = require('path');
const { keyOf, parentOf, baseOf, norm } = require('./index-store');
const { nomeSeguro, chaveDaParte, PASTA_RAIZ } = require('./sync');
const { VAULT_ROOT } = require('./crypto-vault');

const ESPERA_LEGENDA = 10 * 60 * 1000;
const tag = (pt) => chaveDaParte(pt) || 'tdc:' + pt.msgId;

class Pastas {
  constructor(engine) {
    this.e = engine;
    this.pendentes = new Set();
    this._criando = new Map();
    this._timer = null;
  }

  get index() { return this.e.index; }
  get tg() { return this.e.tg; }
  log(...a) { this.e.log(...a); }

  mapa() { const m = this.index.meta; if (!m.pastas || typeof m.pastas !== 'object') m.pastas = {}; return m.pastas; }
  uploadMappings() {
    const meta = this.index.meta;
    if (!meta.uploadMappings || typeof meta.uploadMappings !== 'object') meta.uploadMappings = {};
    return meta.uploadMappings;
  }

  topo(p) {
    const n = norm(p);
    const seg = n.split('/')[1];
    if (!seg) return null;
    const t = '/' + seg;
    if (keyOf(t) === keyOf(PASTA_RAIZ) || keyOf(t) === keyOf(VAULT_ROOT)) return null;
    return t;
  }

  entrada(top) { return top ? this.mapa()[keyOf(top)] || null : null; }
  porCanal(id) { return Object.values(this.mapa()).find((x) => x.ref && String(x.ref.id) === String(id)) || null; }

  async canalPara(p) {
    const n = norm(p);
    const mapping = this.mapeamentoPara(n);
    if (mapping) return mapping.ref;
    if (keyOf(n) === keyOf(PASTA_RAIZ) || keyOf(n).startsWith(keyOf(PASTA_RAIZ) + '/')) {
      throw new Error('Для этой папки не назначен чат Telegram для загрузки. Назначьте чат на странице «Чаты и каналы».');
    }
    const top = this.topo(p);
    if (!top || norm(p) === top) return null;
    const node = this.index.get(top);
    if (!node || node.type !== 'dir') return null;
    const e = this.entrada(top);
    if (e && !e.off) return e.ref;
    return (await this._criar(top)).ref;
  }

  mapeamentoPara(p) {
    const n = norm(p);
    return Object.values(this.uploadMappings())
      .filter((entry) => !entry.off && (n === norm(entry.path) || n.startsWith(norm(entry.path) + '/')))
      .sort((a, b) => norm(b.path).length - norm(a.path).length)[0] || null;
  }

  legendaPara(p, legenda) {
    return this.mapeamentoPara(p) ? '' : legenda;
  }

  async configurarDestinoConversa(key, enabled) {
    if (!this.tg || !this.tg.peer) throw new Error('Сначала войдите в аккаунт Telegram.');
    const conversas = await this.tg.listarConversas();
    const conversa = conversas.find((item) => item.key === key);
    if (!conversa || !['grupo', 'canal'].includes(conversa.kind)) {
      throw new Error('Выберите существующую группу или канал Telegram.');
    }
    const mappings = this.uploadMappings();
    if (!enabled) {
      mappings[key] = { ...(mappings[key] || { key, ref: conversa.ref }), key, off: true, at: Date.now() };
      this.index.changed();
      this.log(`Загрузка в чат «${conversa.title}» отключена.`);
      return null;
    }

    const existing = mappings[key];
    if (existing && !existing.off) return existing;

    let folderPath = existing?.path || null;
    for (const node of this.index.nodes.values()) {
      if (folderPath) break;
      if (node.type !== 'file' || !keyOf(node.path).startsWith(keyOf(PASTA_RAIZ) + '/')) continue;
      if ((node.parts || []).some((part) => part.chat
        && part.chat.type === conversa.ref.type
        && String(part.chat.id) === String(conversa.ref.id))) {
        folderPath = '/' + node.path.split('/')[1] + '/' + node.path.split('/')[2];
        break;
      }
    }

    const basePath = `${PASTA_RAIZ}/${nomeSeguro(conversa.title, 'Чат')}`;
    folderPath ||= basePath;
    const pathInUse = () => Object.values(mappings).some((item) => item.key !== key
      && !item.off && keyOf(item.path) === keyOf(folderPath));
    const current = this.index.get(folderPath);
    if ((current && current.type !== 'dir') || pathInUse()) {
      let suffix = 2;
      while (this.index.get(`${basePath} (${suffix})`) || Object.values(mappings)
        .some((item) => !item.off && keyOf(item.path) === keyOf(`${basePath} (${suffix})`))) suffix++;
      folderPath = `${basePath} (${suffix})`;
    }

    this.index.mkdirp(folderPath, true);
    const mapping = {
      key,
      path: folderPath,
      title: conversa.title,
      kind: conversa.kind,
      ref: conversa.ref,
      off: false,
      at: Date.now(),
    };
    mappings[key] = mapping;
    this.index.changed();
    this.log(`Новые файлы из ${folderPath} будут отправляться сообщениями в чат «${conversa.title}».`);
    return mapping;
  }

  _criar(top) {
    const k = keyOf(top);
    if (this._criando.has(k)) return this._criando.get(k);
    const pr = (async () => {
      const antiga = this.mapa()[k];
      if (antiga && antiga.off) {
        antiga.off = false; antiga.at = Date.now(); antiga.lastId = 0;
        this.index.changed();
        this.log(`Папка «${baseOf(top)}» снова привязана к каналу «${antiga.title}».`);
        return antiga;
      }
      const titulo = baseOf(top);
      const ref = await this.tg.criarCanal(titulo);
      const e = { path: top, title: titulo, ref, lastId: 0, at: Date.now() };
      this.mapa()[k] = e;
      this.index.changed();
      this.log(`Создан приватный канал «${titulo}» для папки ${top}.`);
      return e;
    })().finally(() => this._criando.delete(k));
    this._criando.set(k, pr);
    return pr;
  }

  aoCriarPasta(p) { const t = this.topo(p); if (t) { this.pendentes.add(t); this._agendar(); } }

  aoMover(from, to, copia) {
    const deTop = this.topo(from), paraTop = this.topo(to);
    const e = this.entrada(deTop);
    if (!copia && e && norm(from) === deTop) {
      if (paraTop && norm(to) === paraTop) {
        delete this.mapa()[keyOf(deTop)];
        e.path = paraTop; e.title = baseOf(paraTop); e.at = Date.now();
        this.mapa()[keyOf(paraTop)] = e;
        this.index.changed();
        if (!e.off) this.tg.renomearCanal(e.ref, e.title).then(() => this.log(`Канал переименован в «${e.title}».`)).catch((x) => this.log('Не удалось переименовать канал:', x.errorMessage || x.message));
        return;
      }
      e.off = true; e.at = Date.now(); this.index.changed();
    }
    if (paraTop) { this.pendentes.add(paraTop); this._agendar(); }
  }

  antesDeApagar(p) {
    const top = this.topo(p);
    const e = this.entrada(top);
    if (!e || norm(p) !== top || e.off) return false;
    e.off = true; e.at = Date.now();
    this.index.changed();
    this.log(`Папка «${baseOf(top)}» скрыта с диска. Канал «${e.title}» и файлы сохранены в Telegram.`);
    return true;
  }

  _agendar() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.processarPendentes().catch((x) => this.log('Папки:', x.errorMessage || x.message)), 8000);
  }

  async processarPendentes() {
    const lista = [...this.pendentes];
    this.pendentes.clear();
    for (const top of lista) {
      const node = this.index.get(top);
      if (!node || node.type !== 'dir') continue;
      const e = this.entrada(top);
      const ref = e && !e.off ? e.ref : (await this._criar(top)).ref;
      await this.realocar(top, ref);
    }
  }

  async realocar(top, ref) {
    const grupos = new Map();
    const walk = (k) => {
      for (const ck of this.index.children.get(k) || []) {
        const n = this.index.nodes.get(ck);
        if (!n) continue;
        if (n.type === 'dir') { walk(ck); continue; }
        (n.parts || []).forEach((pt, i) => {
          if (pt.enc) return;
          if (pt.chat && pt.chat.type === 'channel' && String(pt.chat.id) === String(ref.id)) return;
          const og = pt.chat ? JSON.stringify(pt.chat) : 'tdc';
          if (!grupos.has(og)) grupos.set(og, []);
          grupos.get(og).push({ n, i });
        });
      }
    };
    walk(keyOf(top));
    let movidos = 0;
    for (const [og, itens] of grupos) {
      const de = og === 'tdc' ? null : JSON.parse(og);
      for (let a = 0; a < itens.length; a += 100) {
        const lote = itens.slice(a, a + 100);
        let novos;
        try { novos = await this.tg.encaminhar(de, lote.map((x) => x.n.parts[x.i].msgId), ref); }
        catch (x) { this.log('Не удалось перенести файлы в канал папки:', x.errorMessage || x.message); continue; }
        const antigos = [];
        lote.forEach((x, j) => {
          if (!novos[j]) return;
          const velho = x.n.parts[x.i];
          antigos.push(velho);
          x.n.parts[x.i] = { ...velho, msgId: novos[j], chat: ref, dono: true };
          movidos++;
        });
        this.index.changed();
        await this.e.apagarOrfas(antigos);
      }
    }
    if (movidos) this.log(`Файлов перенесено в канал папки ${top}: ${movidos}.`);
  }

  async detectar() {
    const canais = await this.tg.meusCanais();
    const chats = this.index.meta.sync?.chats || {};
    const vistos = new Set();
    for (const c of canais) {
      vistos.add(String(c.id));
      const e = this.porCanal(c.id);
      if (e) {
        if (e.off || c.title === e.title) continue;
        const novo = '/' + nomeSeguro(c.title, 'Канал');
        if (keyOf(novo) !== keyOf(e.path) && !this.index.get(novo) && this.index.get(e.path)) {
          this.index.move(e.path, novo);
          delete this.mapa()[keyOf(e.path)];
          this.mapa()[keyOf(novo)] = e;
          this.log(`Канал переименован в Telegram: папка ${e.path} -> ${novo}.`);
          e.path = novo;
        }
        e.title = c.title; e.at = Date.now();
        this.index.changed();
        continue;
      }
      if (chats['c' + c.id] && chats['c' + c.id].on) continue;
      let p = '/' + nomeSeguro(c.title, 'Канал');
      if (keyOf(p) === keyOf(VAULT_ROOT) || keyOf(p) === keyOf(PASTA_RAIZ)) p = p + ' (канал)';
      const existente = this.index.get(p);
      if (existente && existente.type !== 'dir') continue;
      const ocupada = this.entrada(p);
      if (ocupada && !ocupada.off) { p = p + ' (канал)'; if (this.index.get(p) || this.entrada(p)) continue; }
      this.index.mkdirp(p, true);
      this.mapa()[keyOf(p)] = { path: this.index.get(p).path, title: c.title, ref: { type: 'channel', id: String(c.id), hash: String(c.hash) }, lastId: 0, at: Date.now() };
      this.index.changed();
      this.log(`Найден приватный канал «${c.title}»: добавлена папка ${p}.`);
    }
    for (const e of Object.values(this.mapa())) {
      if (e.off || vistos.has(String(e.ref.id))) continue;
      if (await this.tg.canalExiste(e.ref)) continue;
      e.off = true; e.apagado = true; e.at = Date.now();
      if (this.index.get(e.path)) this.index.remove(e.path);
      this.index.changed();
      this.log(`Канал «${e.title}» удалён в Telegram: папка ${e.path} убрана с диска.`);
    }
  }

  async importar() {
    const conhecidas = new Set();
    for (const n of this.index.nodes.values()) if (n.type === 'file') for (const pt of n.parts || []) conhecidas.add(tag(pt));
    let total = 0;
    for (const e of Object.values(this.mapa())) {
      if (e.off) continue;
      if (!this.index.get(e.path)) this.index.mkdirp(e.path, true);
      const ck = 'c' + e.ref.id;
      let maior = e.lastId || 0, novos = 0, menorAdiado = Infinity;
      for await (const { msg, info } of this.tg.varrerCanal(e.ref, e.lastId || 0)) {
        maior = Math.max(maior, msg.id);
        if (!info || conhecidas.has(ck + ':' + msg.id)) continue;
        const legenda = String(msg.message || '');
        if (legenda.startsWith('🔒 #telegadisk-vault')) continue;
        let destino = `${e.path}/${nomeSeguro(info.name, 'file_' + msg.id)}`;
        if (legenda.startsWith('📁 ')) {
          if (/\((?:часть|parte) \d+\/\d+\)$/.test(legenda)) continue;
          if (Date.now() - msg.date * 1000 < ESPERA_LEGENDA) { menorAdiado = Math.min(menorAdiado, msg.id); continue; }
          const orig = norm(legenda.slice(2).trim());
          const rel = orig.split('/').slice(2).join('/');
          if (rel) destino = `${e.path}/${rel.split('/').map((s) => nomeSeguro(s)).join('/')}`;
        }
        const dir = parentOf(destino);
        const dn = this.index.get(dir);
        if (dn && dn.type !== 'dir') continue;
        this.index.mkdirp(dir, true);
        let p = destino;
        if (this.index.get(p)) { const ext = path.posix.extname(p); const b = p.slice(0, p.length - ext.length); for (let i = 2; this.index.get(p); i++) p = `${b} (${i})${ext}`; }
        const parte = { msgId: msg.id, size: info.size, chat: e.ref, dono: !!msg.out };
        if (info.thumb) parte.thumb = info.thumb;
        this.index.putFile(p, { size: info.size, parts: [parte], mtime: (msg.date || 0) * 1000 || Date.now() });
        conhecidas.add(ck + ':' + msg.id);
        novos++; total++;
      }
      if (menorAdiado !== Infinity) maior = Math.max(e.lastId || 0, Math.min(maior, menorAdiado - 1));
      if (maior !== e.lastId) { e.lastId = maior; this.index.changed(); }
      if (novos) this.log(`Канал «${e.title}»: добавлено новых файлов в ${e.path} — ${novos}.`);
    }
    return total;
  }

  async verificarApagados() {
    for (const e of Object.values(this.mapa())) {
      if (e.off) continue;
      const itens = [];
      const walk = (k) => {
        for (const ck of this.index.children.get(k) || []) {
          const n = this.index.nodes.get(ck);
          if (!n) continue;
          if (n.type === 'dir') walk(ck);
          else for (const pt of n.parts || []) if (pt.chat && String(pt.chat.id) === String(e.ref.id)) itens.push({ n, id: pt.msgId });
        }
      };
      walk(keyOf(e.path));
      const sumiram = new Set();
      for (let a = 0; a < itens.length; a += 100) {
        const lote = itens.slice(a, a + 100);
        const existe = await this.tg.mensagensExistem(e.ref, lote.map((x) => x.id));
        lote.forEach((x, j) => { if (!existe[j]) sumiram.add(x.n.path); });
      }
      for (const p of sumiram) {
        if (!this.index.get(p)) continue;
        const restos = this.index.remove(p);
        await this.e.apagarOrfas(restos.filter((pt) => !(pt.chat && String(pt.chat.id) === String(e.ref.id))));
      }
      if (sumiram.size) this.log(`Канал «${e.title}»: убрано с диска удалённых в Telegram файлов — ${sumiram.size}.`);
    }
  }

  reativar(chave) {
    const e = this.mapa()[chave];
    if (!e) throw new Error('Папка не найдена.');
    if (e.apagado) throw new Error('Этот канал был удалён в Telegram.');
    const p = e.path;
    if (this.index.get(p) && this.entrada(p) !== e) throw new Error(`Папка ${p} уже существует. Сначала переименуйте её.`);
    e.off = false; e.lastId = 0; e.at = Date.now();
    this.index.mkdirp(p, true);
    this.index.changed();
    return e;
  }

  lista() {
    return Object.entries(this.mapa()).map(([k, e]) => {
      let arquivos = 0;
      if (!e.off) for (const n of this.index.nodes.values()) if (n.type === 'file' && keyOf(n.path).startsWith(k + '/')) arquivos++;
      return { chave: k, path: e.path, title: e.title, off: !!e.off, apagado: !!e.apagado, arquivos };
    }).sort((a, b) => a.path.localeCompare(b.path, 'ru'));
  }
}

module.exports = { Pastas, tag };
