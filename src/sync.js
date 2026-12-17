'use strict';
// Синхронизация чатов Telegram и трёхстороннее слияние индекса между компьютерами.
const path = require('path');
const crypto = require('crypto');
const { keyOf } = require('./index-store');

const PASTA_RAIZ = '/Telegram';

const CATEGORIAS = [
  ['Фото', /^(jpe?g|png|gif|webp|bmp|heic|heif|tiff?|svg|ico|raw|cr2|nef|dng|psd)$/],
  ['Видео', /^(mp4|mkv|avi|mov|wmv|flv|webm|m4v|3gp|ts|mts|m2ts|mpe?g|vob)$/],
  ['Музыка', /^(mp3|wav|flac|aac|ogg|oga|opus|m4a|wma|aiff?|mid|midi)$/],
  ['Документы', /^(pdf|docx?|xlsx?|xlsm|pptx?|txt|rtf|odt|ods|odp|csv|epub|mobi|azw3?|md|json|xml|html?|srt|ass)$/],
  ['Программы', /^(exe|msi|msix|appx|apk|apks|xapk|apkm|aab|dmg|pkg|deb|rpm|appimage|bat|cmd|ps1|jar|sh|reg)$/],
  ['Архивы', /^(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|img|cab)$/],
];

function categoria(nome, mime) {
  const ext = path.extname(nome || '').slice(1).toLowerCase();
  for (const [cat, re] of CATEGORIAS) if (re.test(ext)) return cat;
  const m = String(mime || '');
  if (m.startsWith('image/')) return 'Фото';
  if (m.startsWith('video/')) return 'Видео';
  if (m.startsWith('audio/')) return 'Музыка';
  if (/pdf|msword|officedocument|text\//.test(m)) return 'Документы';
  if (/android\.package|msdownload|x-msi/.test(m)) return 'Программы';
  if (/zip|rar|7z|compressed|tar/.test(m)) return 'Архивы';
  return 'Другое';
}

function nomeSeguro(s, padrao) {
  let n = String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  if (!n) n = padrao || 'без_имени';
  if (n.length > 150) { const ext = path.extname(n).slice(0, 12); n = n.slice(0, 150 - ext.length) + ext; }
  return n;
}

const chaveDoRef = (ref) => (ref.type === 'self' ? 'self' : (ref.type === 'channel' ? 'c' : ref.type === 'chat' ? 'g' : 'u') + ref.id);
const chaveDaParte = (pt) => (pt.chat ? chaveDoRef(pt.chat) + ':' + pt.msgId : null);

function caminhoLivre(index, p) {
  if (!index.get(p)) return p;
  const ext = path.posix.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) { const c = `${base} (${i})${ext}`; if (!index.get(c)) return c; }
}

async function importarConversas(tg, index, conversas, { log, progresso, cancelado } = {}) {
  const conhecidas = new Set();
  for (const n of index.nodes.values()) if (n.type === 'file') for (const pt of n.parts || []) { const k = chaveDaParte(pt); if (k) conhecidas.add(k); }
  let total = 0;
  for (const c of conversas) {
    if (cancelado && cancelado()) break;
    const pasta = `${PASTA_RAIZ}/${nomeSeguro(c.title, 'Чат')}`;
    const ck = chaveDoRef(c.ref);
    let maior = c.lastId || 0, novos = 0, vistos = 0;
    if (progresso) progresso({ conversa: c.title, novos: 0, vistos: 0 });
    for await (const { msg, info } of tg.varrerMidia(c.ref, c.lastId || 0)) {
      if (cancelado && cancelado()) break;
      vistos++;
      maior = Math.max(maior, msg.id);
      if (!info || conhecidas.has(ck + ':' + msg.id)) continue;
      const dir = `${pasta}/${categoria(info.name, info.mime)}`;
      index.mkdirp(dir, true);
      const p = caminhoLivre(index, `${dir}/${nomeSeguro(info.name, 'file_' + msg.id)}`);
      const parte = { msgId: msg.id, size: info.size, chat: c.ref, dono: !!msg.out };
      if (info.thumb) parte.thumb = info.thumb;
      index.putFile(p, { size: info.size, parts: [parte], mtime: (msg.date || 0) * 1000 || Date.now() });
      conhecidas.add(ck + ':' + msg.id);
      novos++; total++;
      if (progresso && novos % 10 === 0) progresso({ conversa: c.title, novos, vistos });
    }
    c.lastId = maior;
    c.sinc = Date.now();
    index.changed();
    if (log) log(`Синхронизация: ${c.title} -> новых файлов: ${novos}.`);
  }
  return total;
}

const assinatura = (n) => (!n ? null : n.type === 'dir' ? 'd' : JSON.stringify([n.size, n.parts, n.mtime]));

function mesclarMeta(base, local, remoto) {
  const out = { ...(remoto || {}), ...(local || {}) };
  const cb = base?.sync?.chats || {}, cl = local?.sync?.chats || {}, cr = remoto?.sync?.chats || {};
  const chats = {};
  for (const k of new Set([...Object.keys(cl), ...Object.keys(cr)])) {
    const l = cl[k], r = cr[k];
    let esc = !l ? r : !r ? l : (l.at || 0) >= (r.at || 0) ? l : r;
    esc = { ...esc, lastId: Math.max(l?.lastId || 0, r?.lastId || 0, cb[k]?.lastId || 0) };
    chats[k] = esc;
  }
  out.sync = { ...(remoto?.sync || {}), ...(local?.sync || {}), chats };

  const porCanal = new Map();
  for (const lado of [base?.pastas, remoto?.pastas, local?.pastas]) {
    for (const e of Object.values(lado || {})) {
      if (!e || !e.ref) continue;
      const id = String(e.ref.id);
      const atual = porCanal.get(id);
      const lastId = Math.max(atual?.lastId || 0, e.lastId || 0);
      porCanal.set(id, !atual || (e.at || 0) >= (atual.at || 0) ? { ...e, lastId } : { ...atual, lastId });
    }
  }
  const ids = new Set([...Object.values(local?.pastas || {}), ...Object.values(remoto?.pastas || {})].filter((e) => e && e.ref).map((e) => String(e.ref.id)));
  out.pastas = {};
  for (const id of ids) { const e = porCanal.get(id); out.pastas[keyOf(e.path)] = e; }

  // Слияние Корзины по id
  if (local?.trash || remoto?.trash) {
    const tMap = new Map();
    for (const it of [...(remoto?.trash || []), ...(local?.trash || [])]) {
      if (it && it.id) tMap.set(it.id, it);
    }
    out.trash = [...tMap.values()].sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0)).slice(0, 5000);
  }

  const versions = {};
  for (const filePath of new Set([...Object.keys(local?.versions || {}), ...Object.keys(remoto?.versions || {})])) {
    const byId = new Map();
    for (const version of [...(remoto?.versions?.[filePath] || []), ...(local?.versions?.[filePath] || [])]) {
      const id = version.versionId || `${version.savedAt || version.mtime}-${JSON.stringify(version.parts || [])}`;
      if (!byId.has(id)) byId.set(id, version);
    }
    versions[filePath] = [...byId.values()].sort((a, b) => (b.savedAt || b.mtime || 0) - (a.savedAt || a.mtime || 0)).slice(0, 10);
  }
  out.versions = versions;
  const conflictMap = new Map();
  for (const conflict of [...(remoto?.sync?.conflicts || []), ...(local?.sync?.conflicts || [])]) {
    if (conflict && conflict.id) conflictMap.set(conflict.id, conflict);
  }
  out.sync.conflicts = [...conflictMap.values()].slice(-1000);
  const uploadMappings = new Map();
  for (const mapping of [
    ...Object.values(remoto?.uploadMappings || {}),
    ...Object.values(local?.uploadMappings || {}),
  ]) {
    if (!mapping || !mapping.key) continue;
    const current = uploadMappings.get(mapping.key);
    if (!current || (mapping.at || 0) >= (current.at || 0)) uploadMappings.set(mapping.key, mapping);
  }
  out.uploadMappings = Object.fromEntries(uploadMappings);
  return out;
}

function mesclarIndices(base, local, remoto) {
  const mapa = (j) => new Map((j?.nodes || []).filter((n) => n.path !== '/').map((n) => [keyOf(n.path), n]));
  const B = mapa(base), L = mapa(local), R = mapa(remoto);
  const out = new Map();
  const conflictRecords = new Map([
    ...(local?.meta?.sync?.conflicts || []),
    ...(remoto?.meta?.sync?.conflicts || []),
  ].filter((item) => item && item.id).map((item) => [item.id, item]));
  for (const k of new Set([...L.keys(), ...R.keys()])) {
    const b = B.get(k), l = L.get(k), r = R.get(k);
    const sb = assinatura(b), sl = assinatura(l), sr = assinatura(r);
    let pega = null;
    if (l && r) {
      pega = sl === sr ? l : sl === sb ? r : sr === sb ? l : ((r.mtime || 0) > (l.mtime || 0) ? r : l);
      if (l.type === 'file' && r.type === 'file' && sl !== sr && (!b || (sl !== sb && sr !== sb))) {
        const winner = pega;
        const loser = winner === l ? r : l;
        const id = crypto.createHash('sha1').update(JSON.stringify([keyOf(l.path), ...[sl, sr].sort()])).digest('hex').slice(0, 10);
        const ext = path.extname(l.path);
        const stem = path.basename(l.path, ext);
        const dir = path.posix.dirname(l.path);
        const conflictPath = path.posix.join(dir, `${stem} (конфликт-${id})${ext}`);
        const conflictKey = keyOf(conflictPath);
        const existing = out.get(conflictKey);
        if (!existing || assinatura(existing) === assinatura(loser)) {
          out.set(conflictKey, { ...loser, path: conflictPath });
          conflictRecords.set(id, { id, path: l.path, conflictPath, createdAt: Date.now() });
        }
      }
    }
    else if (l) pega = b && sl === sb ? null : l;
    else pega = b && sr === sb ? null : r;
    if (pega) out.set(k, pega);
  }
  const meta = mesclarMeta(base?.meta, local?.meta, remoto?.meta);
  meta.sync.conflicts = [...conflictRecords.values()].slice(-1000);
  const nodes = [...out.values()];
  let igual = nodes.length === R.size && nodes.every((n) => assinatura(R.get(keyOf(n.path))) === assinatura(n));
  if (igual) igual = JSON.stringify(meta.sync?.chats || {}) === JSON.stringify(remoto?.meta?.sync?.chats || {}) && JSON.stringify(meta.pastas || {}) === JSON.stringify(remoto?.meta?.pastas || {});
  return {
    json: { app: 'telegadisk', version: 1, rev: Math.max(local?.rev || 0, remoto?.rev || 0) + (igual ? 0 : 1), nodes, meta },
    igualAoRemoto: igual,
  };
}

module.exports = { importarConversas, mesclarIndices, categoria, nomeSeguro, chaveDoRef, chaveDaParte, PASTA_RAIZ };
