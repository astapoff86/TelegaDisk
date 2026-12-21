'use strict';
// Монтирует локальный WebDAV-сервер как букву диска в Windows (поддержка --read-only и --bwlimit).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

function winfspInstalled() {
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

const driveExists = (L, probe = fs.promises.access, timeoutMs = 300) => new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
  const t = setTimeout(() => finish(false), timeoutMs);
  probe(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
});

async function freeLetters(skip) {
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c));
  const used = await Promise.all(letters.map((L) => (L === skip ? true : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this.readOnly = false;
    this._mountPromise = null;
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-empty.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  mount(options) {
    if (this._mountPromise) return this._mountPromise;
    this._mountPromise = this._mount(options).finally(() => { this._mountPromise = null; });
    return this._mountPromise;
  }

  async _mount({ letter, port, token, label, cacheSizeGB, readOnly, bwLimitMBps }) {
    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(letter)) throw new Error(`Буква диска ${letter}: уже занята. Выберите другую.`);
    if (this.hasRclone() && winfspInstalled()) {
      return this._mountRclone({ letter, port, token, label, cacheSizeGB, readOnly: !!readOnly, bwLimitMBps: Number(bwLimitMBps) || 0 });
    }
    if (!winfspInstalled()) this.log('WinFsp не найден — используется встроенный клиент Windows (лимит 50 МБ на файл).');
    return this._mountNetUse({ letter, port, readOnly: !!readOnly });
  }

  async _mountRclone({ letter, port, token, label, cacheSizeGB, readOnly, bwLimitMBps }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const args = [
      'mount', ':webdav:', `${letter}:`,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--vfs-cache-mode=${readOnly ? 'minimal' : 'full'}`,
      `--vfs-cache-max-size=${cacheSizeGB || 10}G`,
      '--vfs-cache-max-age=168h',
      '--vfs-write-back=3s',
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M',
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'ТелегаДиск'}`,
      '-o', 'FileSystemName=TelegaDisk',
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    if (readOnly) args.push('--read-only');
    if (bwLimitMBps > 0) args.push(`--bwlimit=${bwLimitMBps}M`);

    this.log(`Монтирование через rclone на букву ${letter}:${readOnly ? ' (только чтение)' : ''}`);
    const proc = spawn(this.rclonePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    let lastErr = '';
    const onData = (d) => { const s = d.toString().trim(); if (s) { lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('error', (error) => {
      exited = true;
      lastErr = error.message;
      this.log('Не удалось запустить rclone:', error.message);
      if (this.proc === proc) {
        this.proc = null; this.mode = null; this.letter = null; this.readOnly = false;
        if (this.onUnexpectedExit) this.onUnexpectedExit(null, error);
      }
    });
    proc.on('exit', (code) => {
      exited = true;
      this.log('Процесс rclone завершился с кодом', code);
      if (this.proc === proc) {
        this.proc = null; this.mode = null; this.letter = null; this.readOnly = false;
        if (this.onUnexpectedExit) this.onUnexpectedExit(code);
      }
    });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('Не удалось смонтировать через rclone: ' + lastErr);
      if (await driveExists(letter)) {
        this.mode = 'rclone'; this.letter = letter; this.readOnly = !!readOnly;
        return { mode: 'rclone', letter, readOnly: !!readOnly };
      }
      await sleep(500);
    }
    await this.unmount();
    throw new Error('Истекло время ожидания подключения диска. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
  }

  async _mountNetUse({ letter, port, readOnly }) {
    await this._run('sc', ['start', 'WebClient']);
    const r = await this._run('net', ['use', `${letter}:`, `http://127.0.0.1:${port}/`, '/persistent:no']);
    if (!r.ok) throw new Error('Ошибка базового режима (net use): ' + r.out.trim() + '\nУстановите WinFsp для работы в полном режиме.');
    this.mode = 'netuse'; this.letter = letter; this.readOnly = !!readOnly;
    return { mode: 'netuse', letter, readOnly: !!readOnly };
  }

  async unmount() {
    const letter = this.letter;
    if (this.mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(); } catch {}
      await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
    }
    this.mode = null; this.letter = null; this.readOnly = false;
  }
}

module.exports = { Mounter, winfspInstalled, freeLetters, driveExists };
