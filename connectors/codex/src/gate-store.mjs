/* Состояние Gate: подтверждения, журнал решений, журнал отправок.
   Живёт отдельно от очереди: прокси и насос могут работать в разных процессах.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJson, writeJsonAtomic, sha256 } from './store.mjs';

const MAX_DECISIONS = 500;
const MAX_SENDS = 500;

export class GateStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'gate.json');
    this.sendLog = path.join(dir, 'sends.jsonl');
    this.data = readJson(this.file, null) || { approvals: [], decisions: [], sends: [] };
    this.data.approvals ||= [];
    this.data.decisions ||= [];
    this.data.sends ||= [];
    this.mtime = this.fileMtime();
  }

  fileMtime() {
    try {
      return fs.statSync(this.file).mtimeMs;
    } catch {
      return 0;
    }
  }

  /** Подхватить решения, принятые другим процессом (approve/deny из CLI), без перезапуска. */
  refresh() {
    const mtime = this.fileMtime();
    if (!mtime || mtime === this.mtime) return;
    const data = readJson(this.file, null);
    if (!data) return;
    this.data = data;
    this.data.approvals ||= [];
    this.data.decisions ||= [];
    this.data.sends ||= [];
    this.mtime = mtime;
  }

  save() {
    if (this.data.decisions.length > MAX_DECISIONS) this.data.decisions = this.data.decisions.slice(-MAX_DECISIONS);
    if (this.data.sends.length > MAX_SENDS) this.data.sends = this.data.sends.slice(-MAX_SENDS);
    writeJsonAtomic(this.file, this.data);
    this.mtime = this.fileMtime();
  }

  recordDecision(record) {
    this.data.decisions.push(record);
    this.save();
  }

  recordSend(entry) {
    this.data.sends.push(entry);
    this.save();
    ensureDir(this.dir);
    fs.appendFileSync(this.sendLog, JSON.stringify(entry) + '\n');
  }

  /** Свежий журнал отправок — для пометки собственных действий. */
  recentSends(limit = 200) {
    try {
      const lines = fs.readFileSync(this.sendLog, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch {
      return this.data.sends.slice(-limit);
    }
  }

  createApproval({ tool, argsFingerprint, reason, summary = null }) {
    const approval = {
      id: `ap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      status: 'pending',
      tool,
      argsFingerprint,
      summary,
      reason,
      until: null
    };
    this.data.approvals.push(approval);
    this.save();
    return approval;
  }

  decide(id, status, { minutes = 30 } = {}) {
    this.refresh();
    const approval = this.data.approvals.find((item) => item.id === id);
    if (!approval) {
      const error = new Error(`Подтверждение ${id} не найдено`);
      error.code = 'approval_not_found';
      throw error;
    }
    approval.status = status;
    approval.decidedAt = new Date().toISOString();
    approval.until = status === 'approved' ? new Date(Date.now() + minutes * 60000).toISOString() : null;
    this.save();
    return approval;
  }

  pending() {
    this.refresh();
    return this.data.approvals.filter((item) => item.status === 'pending');
  }
}

export function textHash(text) {
  return text ? sha256(text) : null;
}
