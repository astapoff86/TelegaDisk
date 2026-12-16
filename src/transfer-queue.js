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
    this.running = false;
    this.stopping = false;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const job of saved.jobs || []) {
        if (!job || !job.id || !Array.isArray(job.files)) continue;
        if (job.status === 'uploading' || job.status === 'queued') {
          job.status = 'queued';
          job.error = null;
        } else if (job.status === 'cancelling') {
          job.status = 'cancelled';
          job.error = 'Передача отменена до перезапуска приложения.';
        }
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

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job || ['failed', 'cancelled'].includes(job.status)) throw new Error('Передача не найдена или уже завершена.');
    if (job.status === 'uploading') {
      const controller = this.controllers.get(id);
      if (controller) controller.abort();
      job.status = 'cancelling';
    } else {
      job.status = 'cancelled';
      const waiter = this.waiters.get(id);
      if (waiter) { waiter.reject(new Error('Передача отменена. Её можно повторить из очереди.')); this.waiters.delete(id); }
    }
    this._save();
    return true;
  }

  async remove(id) {
    const job = this.jobs.get(id);
    if (!job || !['failed', 'cancelled'].includes(job.status)) throw new Error('Можно удалить только завершённую с ошибкой или отменённую передачу.');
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
        const job = [...this.jobs.values()].find((item) => item.status === 'queued');
        if (!job) break;
        const controller = new AbortController();
        this.controllers.set(job.id, controller);
        job.status = 'uploading';
        job.error = null;
        this._save();
        try {
          const result = await this.runJob(job, controller.signal, (done) => {
            job.done = done;
            this.onChange();
          }, () => this._save());
          job.files.forEach((file) => fs.rmSync(file, { force: true }));
          this.jobs.delete(job.id);
          const waiter = this.waiters.get(job.id);
          if (waiter) waiter.resolve(result);
          this.waiters.delete(job.id);
        } catch (error) {
          job.status = this.stopping ? 'queued' : controller.signal.aborted ? 'cancelled' : 'failed';
          job.error = job.status === 'queued' ? null : String(error.message || error);
          const waiter = this.waiters.get(job.id);
          if (waiter) waiter.reject(error);
          this.waiters.delete(job.id);
          if (job.status !== 'queued') this.log(`Передача «${job.name}» ${job.status === 'cancelled' ? 'отменена' : 'остановлена'}: ${job.error}`);
        } finally {
          this.controllers.delete(job.id);
          this._save();
        }
      }
    } finally {
      this.running = false;
      if (!this.stopping && [...this.jobs.values()].some((job) => job.status === 'queued')) this._pump();
    }
  }
}

module.exports = { TransferQueue };
