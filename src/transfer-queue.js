'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class TransferQueue {
  constructor({ directory, runJob, onRemove, onChange, log }) {
    this.directory = directory;
    this.file = path.join(directory, 'upload-queue.json');
    this.runJob = runJob;
    this.onRemove = onRemove || (async () => {});
    this.onChange = onChange || (() => {});
    this.log = log || (() => {});
    this.jobs = new Map();
    this.controllers = new Map();
    this.waiters = new Map();
    this.settled = new Map();
    this.running = false;
    this.stopping = false;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const job of saved.jobs || []) {
        if (!job || !job.id || !Array.isArray(job.files)) continue;
        if (job.status === 'cancelling') {
          job.cancelRequested = true;
          job.error = null;
        } else if (job.status === 'uploading' || job.status === 'queued') {
          job.status = 'queued';
          job.error = null;
        }
        delete job.commitStarted;
        this.jobs.set(job.id, job);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.log('Не удалось прочитать очередь передач:', error.message);
    }
  }

  state() {
    return [...this.jobs.values()].map(({ id, name, destination, status, done, total, error, createdAt }) => ({
      id, name, destination, status, done: done || 0, total: total || 0, error: error || null, createdAt,
    }));
  }

  _save() {
    fs.mkdirSync(this.directory, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, jobs: [...this.jobs.values()] }));
    fs.renameSync(tmp, this.file);
    this.onChange();
  }

  enqueue(data) {
    const job = { ...data, id: crypto.randomBytes(8).toString('hex'), status: 'queued', done: 0, createdAt: Date.now(), uploadedParts: [] };
    this.jobs.set(job.id, job);
    this._save();
    const result = new Promise((resolve, reject) => this.waiters.set(job.id, { resolve, reject }));
    this._pump();
    return result;
  }

  retry(id) {
    const job = this.jobs.get(id);
    if (!job || !['failed', 'cancelled'].includes(job.status)) throw new Error('Передача не найдена или ещё выполняется.');
    job.status = 'queued';
    job.error = null;
    job.done = 0;
    this._save();
    this._pump();
    return true;
  }

  async cancel(id) {
    const job = this.jobs.get(id);
    if (!job || ['failed', 'cancelled'].includes(job.status)) throw new Error('Передача не найдена или уже завершена.');
    if (job.commitStarted) throw new Error('Файл уже отправлен; отменить завершённую передачу нельзя.');
    job.cancelRequested = true;
    if (job.status === 'uploading') {
      const controller = this.controllers.get(id);
      if (controller) controller.abort();
      job.status = 'cancelling';
      this._save();
      const settled = this.settled.get(id);
      if (settled) await settled;
      const current = this.jobs.get(id);
      if (current?.status === 'cleanup-failed') throw new Error(current.error);
    } else {
      const waiter = this.waiters.get(id);
      if (waiter) { waiter.reject(new Error('Передача отменена и удалена.')); this.waiters.delete(id); }
      await this._cleanupCancelledJob(job);
    }
    return true;
  }

  async _cleanupCancelledJob(job) {
    try {
      await this.onRemove(job);
      job.files.forEach((file) => fs.rmSync(file, { force: true }));
      this.jobs.delete(job.id);
      this._save();
      this.log(`Передача «${job.name}» отменена и удалена.`);
    } catch (error) {
      job.status = 'cleanup-failed';
      job.error = `Не удалось очистить отменённую передачу: ${error.message || error}`;
      delete job.cancelRequested;
      this._save();
      this.log(job.error);
      throw error;
    }
  }

  async remove(id) {
    const job = this.jobs.get(id);
    if (!job || !['failed', 'cancelled', 'cleanup-failed'].includes(job.status)) throw new Error('Можно удалить только завершённую с ошибкой или отменённую передачу.');
    await this.onRemove(job);
    job.files.forEach((file) => fs.rmSync(file, { force: true }));
    this.jobs.delete(id);
    this._save();
    return true;
  }

  resume() {
    this.stopping = false;
    this._pump();
  }

  pause() {
    this.stopping = true;
    for (const controller of this.controllers.values()) controller.abort();
  }

  async _pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (true) {
        if (this.stopping) break;
        const cancelled = [...this.jobs.values()].find((item) => item.cancelRequested);
        if (cancelled) {
          try {
            await this._cleanupCancelledJob(cancelled);
          } catch {}
          continue;
        }
        const job = [...this.jobs.values()].find((item) => item.status === 'queued');
        if (!job) break;
        const controller = new AbortController();
        this.controllers.set(job.id, controller);
        let settle;
        const settled = new Promise((resolve) => { settle = resolve; });
        this.settled.set(job.id, settled);
        job.status = 'uploading';
        job.error = null;
        this._save();
        try {
          const result = await this.runJob(job, controller.signal, (done) => {
            job.done = done;
            this.onChange();
          }, () => this._save());
          if (job.cancelRequested) {
            await this._cleanupCancelledJob(job);
            const waiter = this.waiters.get(job.id);
            if (waiter) waiter.reject(new Error('Передача отменена и удалена.'));
            this.waiters.delete(job.id);
          } else {
            job.files.forEach((file) => fs.rmSync(file, { force: true }));
            this.jobs.delete(job.id);
            const waiter = this.waiters.get(job.id);
            if (waiter) waiter.resolve(result);
            this.waiters.delete(job.id);
          }
        } catch (error) {
          const waiter = this.waiters.get(job.id);
          if (job.cancelRequested) {
            if (job.status !== 'cleanup-failed') {
              try {
                await this._cleanupCancelledJob(job);
              } catch {}
            }
            if (waiter) waiter.reject(new Error('Передача отменена.'));
            this.waiters.delete(job.id);
          } else {
            job.status = this.stopping ? 'queued' : controller.signal.aborted ? 'cancelled' : 'failed';
            job.error = job.status === 'queued' ? null : String(error.message || error);
            if (waiter) waiter.reject(error);
            this.waiters.delete(job.id);
            if (job.status !== 'queued') this.log(`Передача «${job.name}» остановлена: ${job.error}`);
          }
        } finally {
          this.controllers.delete(job.id);
          this.settled.delete(job.id);
          settle();
          if (this.jobs.has(job.id)) this._save();
        }
      }
    } finally {
      this.running = false;
      if (!this.stopping && [...this.jobs.values()].some((job) => job.status === 'queued')) this._pump();
    }
  }
}

module.exports = { TransferQueue };
