'use strict';
// Виртуальная Корзина для защиты от случайного удаления файлов через Проводник Windows.
// В сетевых/WebDAV дисках Windows удаляет файлы мимо системной Корзины — этот модуль перехватывает
// удаление, сохраняя ссылки на сообщения Telegram в индексе до истечения срока хранения.
const path = require('path');
const crypto = require('crypto');
const { parentOf, baseOf } = require('./index-store');

const MAX_ITENS = 5000;

class Lixeira {
  constructor(index) {
    this.index = index;
  }

  itens() {
    if (!Array.isArray(this.index.meta.trash)) this.index.meta.trash = [];
    return this.index.meta.trash;
  }

  /** Сохраняет удалённые файловые узлы в корзину. */
  guardar(fileNodes) {
    const lista = this.itens();
    const now = Date.now();
    for (const n of fileNodes) {
      if (!n || n.type !== 'file' || !n.parts || !n.parts.length) continue;
      lista.unshift({
        id: crypto.randomBytes(6).toString('hex'),
        path: n.path,
        name: baseOf(n.path),
        size: n.size || 0,
        parts: n.parts,
        mtime: n.mtime || now,
        deletedAt: now,
      });
    }
    let excedente = [];
    if (lista.length > MAX_ITENS) {
      const removidos = lista.splice(MAX_ITENS);
      for (const r of removidos) excedente.push(...(r.parts || []));
    }
    this.index.changed();
    return excedente;
  }

  /** Восстанавливает элемент из корзины обратно в дерево диска. */
  restaurar(id) {
    const lista = this.itens();
    const idx = lista.findIndex((x) => x.id === id);
    if (idx < 0) throw new Error('Элемент не найден в корзине.');
    const item = lista[idx];
    let destino = item.path || ('/' + item.name);
    const dir = parentOf(destino);
    this.index.mkdirp(dir, true);
    if (this.index.get(destino)) {
      const ext = path.posix.extname(destino);
      const base = destino.slice(0, destino.length - ext.length);
      for (let i = 1; ; i++) {
        const cand = i === 1 ? `${base} (восстановлен)${ext}` : `${base} (восстановлен ${i})${ext}`;
        if (!this.index.get(cand)) { destino = cand; break; }
      }
    }
    lista.splice(idx, 1);
    this.index.putFile(destino, { size: item.size, parts: item.parts, mtime: item.mtime });
    return { path: destino, name: baseOf(destino) };
  }

  /** Безвозвратно удаляет один элемент из корзины и возвращает его части для очистки в Telegram. */
  excluir(id) {
    const lista = this.itens();
    const idx = lista.findIndex((x) => x.id === id);
    if (idx < 0) return [];
    const [item] = lista.splice(idx, 1);
    this.index.changed();
    return item.parts || [];
  }

  /** Полностью очищает корзину и возвращает все освободившиеся части. */
  esvaziar() {
    const lista = this.itens();
    if (!lista.length) return [];
    const parts = [];
    for (const it of lista) parts.push(...(it.parts || []));
    this.index.meta.trash = [];
    this.index.changed();
    return parts;
  }

  /** Удаляет просроченные элементы старше заданного числа дней. */
  limparExpirados(dias = 30) {
    const lista = this.itens();
    if (!lista.length) return [];
    const limite = Date.now() - Math.max(1, Number(dias) || 30) * 86400 * 1000;
    const ficam = [];
    const parts = [];
    for (const it of lista) {
      if ((it.deletedAt || 0) < limite) parts.push(...(it.parts || []));
      else ficam.push(it);
    }
    if (parts.length) {
      this.index.meta.trash = ficam;
      this.index.changed();
    }
    return parts;
  }

  resumo() {
    const lista = this.itens();
    let bytes = 0;
    for (const it of lista) bytes += it.size || 0;
    return {
      count: lista.length,
      bytes,
      items: lista.slice(0, 300).map(({ id, path: p, name, size, deletedAt }) => ({ id, path: p, name, size, deletedAt })),
    };
  }
}

module.exports = { Lixeira };
