'use strict';
// Инкрементальное резервное копирование выбранных локальных папок ПК в Telegram.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { nomeSeguro } = require('./sync');

const BACKUP_ROOT = '/Резервные копии';
const IGNORAR = /^(thumbs\.db|desktop\.ini|\$recycle\.bin|system volume information|\.ds_store)$/i;

function patternMatches(pattern, rel) {
  const p = String(pattern || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(rel);
}

class BackupPastas {
  constructor(engine) {
    this.e = engine;
    this.rodando = false;
    this.progresso = null;
    this._cancelar = false;
  }

  regras() {
    if (!Array.isArray(this.e.config.backups)) this.e.config.backups = [];
    return this.e.config.backups;
  }

  estado() {
    return { rodando: this.rodando, progresso: this.progresso, regras: this.regras() };
  }

  adicionar(localPath, intervalMin = 60) {
    const abs = path.resolve(String(localPath || '').trim());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error('Указанная папка не существует на компьютере.');
    }
    const lista = this.regras();
    if (lista.some((r) => r.localPath.toLowerCase() === abs.toLowerCase())) {
      throw new Error('Эта папка уже добавлена в список резервного копирования.');
    }
    const base = nomeSeguro(path.basename(abs) || 'Диск', 'Папка');
    let remotePath = `${BACKUP_ROOT}/${base}`;
    let n = 2;
    while (lista.some((r) => r.remotePath.toLowerCase() === remotePath.toLowerCase())) {
      remotePath = `${BACKUP_ROOT}/${base} (${n++})`;
    }
    const regra = {
      id: crypto.randomBytes(5).toString('hex'),
      localPath: abs,
      remotePath,
      enabled: true,
      intervalMin: Math.max(15, Number(intervalMin) || 60),
      lastRun: null,
      lastAdded: 0,
      lastError: null,
    };
    lista.push(regra);
    this.e.saveConfig(this.e.config);
    this.e.log(`Добавлена папка для автобэкапа: ${abs} -> ${remotePath}`);
    this.e._emit();
    return regra;
  }

  atualizar(id, patch) {
    const r = this.regras().find((x) => x.id === id);
    if (!r) throw new Error('Правило резервного копирования не найдено.');
    if ('enabled' in patch) r.enabled = !!patch.enabled;
    if ('intervalMin' in patch) r.intervalMin = Math.max(15, Number(patch.intervalMin) || 60);
    if ('includes' in patch) r.includes = this._normalizarPatterns(patch.includes);
    if ('excludes' in patch) r.excludes = this._normalizarPatterns(patch.excludes);
    if ('limitMBps' in patch) {
      const limit = Number(patch.limitMBps);
      if (!Number.isFinite(limit) || limit < 0 || limit > 1000) throw new Error('Лимит скорости должен быть числом от 0 до 1000 МБ/с.');
      r.limitMBps = limit;
    }
    this.e.saveConfig(this.e.config);
    this.e._emit();
    return r;
  }

  remover(id) {
    const lista = this.regras();
    const idx = lista.findIndex((x) => x.id === id);
    if (idx >= 0) {
      const [rem] = lista.splice(idx, 1);
      this.e.saveConfig(this.e.config);
      this.e.log(`Папка убрана из автобэкапа: ${rem.localPath} (копии в Telegram сохранены).`);
      this.e._emit();
    }
    return true;
  }

  cancelar() { if (this.rodando) this._cancelar = true; }

  _normalizarPatterns(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(',');
    return [...new Set(list.map((item) => String(item).trim().replace(/\\/g, '/').replace(/^\/+/, '')).filter(Boolean))].slice(0, 100);
  }

  _isExcluded(rel, patterns) {
    const segments = rel.split('/');
    return segments.some((_segment, index) => {
      const candidate = segments.slice(0, index + 1).join('/');
      return patterns.some((pattern) => patternMatches(pattern, candidate));
    });
  }

  async _waitForRate(rule, bytes, partSize) {
    const rate = Number(rule.limitMBps) * 1024 * 1024;
    if (!rate) return;
    const now = Date.now();
    const duration = Math.ceil((Math.min(bytes, partSize) / rate) * 1000);
    const scheduledAt = this._rateNextAt || now + duration;
    const wait = Math.max(0, scheduledAt - now);
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    this._rateNextAt = Date.now() + duration;
  }

  async _uploadWithRetry(localPath, displayName, caption, onProgress, canalRef) {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await this.e.tg.uploadFile(localPath, displayName, caption, onProgress, canalRef);
      } catch (err) {
        lastError = err;
        const text = String(err.message || err.errorMessage || '');
        if (/прогресса|длительность загрузки|Отменено/.test(text)) throw err;
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
          if (this._cancelar) throw new Error('Отменено');
        }
      }
    }
    throw lastError;
  }

  async _coletarArquivos(rootDir, rel = '', acum = [], rule = {}) {
    let entries;
    try { entries = await fsp.readdir(path.join(rootDir, rel), { withFileTypes: true }); }
    catch { return acum; }
    for (const ent of entries) {
      if (this._cancelar) break;
      if (IGNORAR.test(ent.name) || ent.name.startsWith('~$') || ent.name.endsWith('.tmp')) continue;
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'TelegaDisk-Data') continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (this._isExcluded(childRel, rule.excludes || [])) continue;
      const full = path.join(rootDir, childRel);
      if (ent.isDirectory()) await this._coletarArquivos(rootDir, childRel, acum, rule);
      else if (ent.isFile()) {
        if (rule.includes && rule.includes.length && !rule.includes.some((pattern) => patternMatches(pattern, childRel))) continue;
        try {
          const st = await fsp.stat(full);
          acum.push({ full, rel: childRel, size: st.size, mtime: Math.floor(st.mtimeMs) });
        } catch {}
      }
    }
    return acum;
  }

  async executar(ruleId = null) {
    if (this.rodando) return false;
    if (!this.e.tg || !this.e.tg.peer) throw new Error('Сначала войдите в аккаунт Telegram.');
    const alvos = this.regras().filter((r) => (ruleId ? r.id === ruleId : r.enabled));
    if (!alvos.length) return 0;

    this.rodando = true;
    this._cancelar = false;
    this._rateNextAt = 0;
    this.e._emit();
    let totalEnviados = 0;

    try {
      for (const r of alvos) {
        if (this._cancelar) break;
        const maxPart = r.limitMBps
          ? Math.min(this.e.partSize(), Math.max(1024 * 1024, r.limitMBps * 1024 * 1024 * 5))
          : this.e.partSize();
        if (!fs.existsSync(r.localPath)) {
          r.lastError = 'Локальная папка недоступна';
          this.e.saveConfig(this.e.config);
          continue;
        }
        r.lastError = null;
        const arquivos = await this._coletarArquivos(r.localPath, '', [], r);
        const pendentes = arquivos.filter((f) => {
          const dest = `${r.remotePath}/${f.rel.split('/').map((s) => nomeSeguro(s)).join('/')}`;
          const ex = this.e.index.get(dest);
          if (!ex || ex.type !== 'file') return true;
          return ex.size !== f.size || Math.abs((ex.mtime || 0) - f.mtime) > 3000;
        });

        let feitos = 0;
        this.progresso = { ruleId: r.id, folderName: path.basename(r.localPath), file: '', doneFiles: 0, totalFiles: pendentes.length };
        this.e._emit();

        const canalRef = await this.e.pastas.canalPara(`${r.remotePath}/_`);
        for (const f of pendentes) {
          if (this._cancelar) break;
          const dest = `${r.remotePath}/${f.rel.split('/').map((s) => nomeSeguro(s)).join('/')}`;
          const dir = dest.slice(0, dest.lastIndexOf('/')) || '/';
          this.e.index.mkdirp(dir, true);
          this.progresso = { ruleId: r.id, folderName: path.basename(r.localPath), file: f.rel, doneFiles: feitos, totalFiles: pendentes.length };
          this.e._emit();

          const parts = [];
          if (f.size === 0) {
            const old = this.e.index.putFile(dest, { size: 0, parts: [], mtime: f.mtime });
            await this.e.apagarOrfas(old);
          } else if (f.size <= maxPart) {
            await this._waitForRate(r, f.size, maxPart);
            const up = await this._uploadWithRetry(f.full, path.basename(dest), `📁 ${dest}`, null, canalRef);
            parts.push(canalRef ? { msgId: up.msgId, size: f.size, chat: canalRef, dono: true } : { msgId: up.msgId, size: f.size });
            const old = this.e.index.putFile(dest, { size: f.size, parts, mtime: f.mtime });
            await this.e.apagarOrfas(old);
          } else {
            const totalParts = Math.ceil(f.size / maxPart);
            const fh = await fsp.open(f.full, 'r');
            try {
              for (let pIdx = 0; pIdx < totalParts; pIdx++) {
                if (this._cancelar) throw new Error('Отменено');
                const offset = pIdx * maxPart;
                const len = Math.min(maxPart, f.size - offset);
                const tmpPart = path.join(this.e.dataDir, 'temp', `bkp_${Date.now()}_${pIdx}.part`);
                fs.mkdirSync(path.dirname(tmpPart), { recursive: true });
                const ws = fs.createWriteStream(tmpPart);
                const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
                let left = len, pos = offset;
                while (left > 0) {
                  const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, left), pos);
                  if (!bytesRead) break;
                  if (!ws.write(buf.subarray(0, bytesRead))) await new Promise((res) => ws.once('drain', res));
                  left -= bytesRead; pos += bytesRead;
                }
                await new Promise((res) => ws.end(res));
                try {
                  const pName = `${path.basename(dest)}.part${String(pIdx + 1).padStart(3, '0')}`;
                  await this._waitForRate(r, len, maxPart);
                  const up = await this._uploadWithRetry(tmpPart, pName, `📁 ${dest} (часть ${pIdx + 1}/${totalParts})`, null, canalRef);
                  parts.push(canalRef ? { msgId: up.msgId, size: len, chat: canalRef, dono: true } : { msgId: up.msgId, size: len });
                } finally { fs.rmSync(tmpPart, { force: true }); }
              }
            } finally { await fh.close().catch(() => {}); }
            const old = this.e.index.putFile(dest, { size: f.size, parts, mtime: f.mtime });
            await this.e.apagarOrfas(old);
          }
          feitos++;
          totalEnviados++;
        }

        r.lastRun = Date.now();
        r.lastAdded = feitos;
        this.e.saveConfig(this.e.config);
        this.e.log(`Автобэкап «${path.basename(r.localPath)}»: обновлено файлов — ${feitos}.`);
      }
      return totalEnviados;
    } catch (err) {
      this.e.log('Ошибка резервного копирования:', err.message);
      throw err;
    } finally {
      this.rodando = false;
      this._rateNextAt = 0;
      this.progresso = null;
      this._cancelar = false;
      this.e._emit();
    }
  }

  async cicloAutomatico() {
    if (this.rodando || !this.e.tg || !this.e.tg.peer) return;
    const agora = Date.now();
    for (const r of this.regras()) {
      if (!r.enabled) continue;
      const ms = (r.intervalMin || 60) * 60 * 1000;
      if (!r.lastRun || agora - r.lastRun >= ms) await this.executar(r.id).catch(() => {});
    }
  }
}

module.exports = { BackupPastas, BACKUP_ROOT, patternMatches };
