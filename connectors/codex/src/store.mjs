/* Хранилище состояния коннектора: атомарная запись JSON.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Запись через временный файл и rename: читатель видит либо старое, либо новое состояние. */
export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = JSON.stringify(value, null, 2) + '\n';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    /* каталог на некоторых ФС нельзя открыть на чтение — не критично */
  }
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function nowIso() {
  return new Date().toISOString();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createLogger(prefix = 'connector') {
  return {
    info: (...args) => console.log(new Date().toISOString(), prefix, ...args),
    warn: (...args) => console.error(new Date().toISOString(), prefix, 'WARN', ...args),
    error: (...args) => console.error(new Date().toISOString(), prefix, 'ERROR', ...args)
  };
}
