'use strict';
// Кэш быстрой предзагрузки («prévias»): хранит на диске только первый блок (1 МБ) каждого файла
// и последний блок для видео/архивов (где находится индекс MP4/ZIP). Благодаря этому папки в Проводнике
// открываются мгновенно без скачивания файлов целиком. Автоматически ограничивает объём (по умолчанию 1 ГБ).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const LIMITE_PADRAO = 1024 * 1024 * 1024; // 1 ГБ

class Previas {
  constructor(dir, limite) {
    this.dir = dir;
    this.limite = limite || LIMITE_PADRAO;
    this.total = 0;
    this.itens = new Map();
    this.pronto = this._carregar();
  }

  async _carregar() {
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      for (const nome of await fsp.readdir(this.dir)) {
        if (!nome.endsWith('.bin')) { fsp.rm(path.join(this.dir, nome), { force: true }).catch(() => {}); continue; }
        try {
          const st = await fsp.stat(path.join(this.dir, nome));
          this.itens.set(nome, { tam: st.size, uso: st.mtimeMs });
          this.total += st.size;
        } catch {}
      }
    } catch {}
  }

  _nome(chave, offset) { return crypto.createHash('sha1').update(chave + '@' + offset).digest('hex') + '.bin'; }

  async ler(chave, offset) {
    await this.pronto;
    const nome = this._nome(chave, offset);
    const it = this.itens.get(nome);
    if (!it) return null;
    try {
      const buf = await fsp.readFile(path.join(this.dir, nome));
      it.uso = Date.now();
      return buf;
    } catch { this.itens.delete(nome); this.total -= it.tam; return null; }
  }

  async gravar(chave, offset, buf) {
    await this.pronto;
    const nome = this._nome(chave, offset);
    if (this.itens.has(nome)) return;
    const tmp = path.join(this.dir, nome + '.tmp');
    try {
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, path.join(this.dir, nome));
      this.itens.set(nome, { tam: buf.length, uso: Date.now() });
      this.total += buf.length;
      if (this.total > this.limite) await this._enxugar();
    } catch { fsp.rm(tmp, { force: true }).catch(() => {}); }
  }

  async _enxugar() {
    const ordem = [...this.itens.entries()].sort((a, b) => a[1].uso - b[1].uso);
    for (const [nome, it] of ordem) {
      if (this.total <= this.limite * 0.85) break;
      this.itens.delete(nome);
      this.total -= it.tam;
      await fsp.rm(path.join(this.dir, nome), { force: true }).catch(() => {});
    }
  }

  async limpar() {
    await this.pronto;
    for (const nome of this.itens.keys()) await fsp.rm(path.join(this.dir, nome), { force: true }).catch(() => {});
    this.itens.clear(); this.total = 0;
  }

  info() { return { arquivos: this.itens.size, bytes: this.total, limite: this.limite }; }
}

module.exports = { Previas };
