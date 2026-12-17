import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

import { getConnection } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

import { botMentions } from './bot-mentions.service.js';
import { botsService } from './bots.service.js';

type Review = { taskId: string; revision: string; targetId: string; targetRevision: string; context: string };
type Origin = {
  id: string; kind: 'worker' | 'once'; sessionId: string; prompt: string; lastAt: number; projectPath: string;
};

function conflict(): never {
  throw new AppError('Task unavailable, changed or already claimed.', { statusCode: 409, code: 'HANDOFF_UNAVAILABLE' });
}

// Only terminal, single-use automation tasks have provenance. A mention, including
// the resulting side chat, can never be a source. Older workers already have an
// unambiguous session and completion notice. Never guess a legacy Home session.
function origins(id: string, home: ReturnType<typeof botsService.handoffHome>, taskId?: string) {
  const rows = getConnection().prepare(`SELECT a.id, a.kind, a.prompt, a.last_at AS lastAt, s.session_id AS sessionId,
    s.project_path AS projectPath, s.provider, s.provider_session_id, s.provider_project_path, s.updated_at, s.custom_name
    FROM bot_automations a JOIN sessions s ON s.session_id = COALESCE(a.completed_session, a.worker_session)
    JOIN projects p ON p.project_path = s.project_path AND p.isArchived = 0
    WHERE a.bot_id = ? AND a.state = 'sent' AND a.enabled = 0 AND a.last_at IS NOT NULL AND s.isArchived = 0
      AND ((a.kind = 'once' AND a.completed_session = s.session_id AND s.project_path = ?)
        OR (a.kind = 'worker' AND a.worker_session = s.session_id AND (a.completed_session IS NOT NULL OR EXISTS
          (SELECT 1 FROM bot_notices WHERE bot_id = a.bot_id AND worker_session = s.session_id AND kind = 'worker'))))
      AND NOT EXISTS (SELECT 1 FROM bot_mentions WHERE session_id = s.session_id)
      AND NOT EXISTS (SELECT 1 FROM bot_automation_runs WHERE rule_id = a.id)
      ${taskId ? 'AND a.id = ?' : 'AND NOT EXISTS (SELECT 1 FROM bot_handoffs WHERE task_id = a.id)'}
    ORDER BY a.last_at DESC`).all(id, home.home, ...(taskId ? [taskId] : [])) as Origin[];
  return rows.flatMap(row => {
    if (row.kind === 'worker' && path.basename(row.projectPath) !== 'bot-' + row.id) return [];
    const revision = createHash('sha256').update(JSON.stringify([home.revision, row])).digest('hex');
    const { id, kind, sessionId, prompt } = row;
    return [{ id, kind, sessionId, prompt, revision }];
  });
}

function list(user: number, id: string) {
  const home = botsService.handoffHome(user, id);
  const rows = getConnection().prepare(`SELECT h.task_id AS id, s.session_id AS sourceSession,
    s.project_path AS sourcePath, d.project_path AS targetPath,
    h.target_id AS targetId, h.request_id AS requestId, a.prompt, b.name, m.session_id AS sessionId
    FROM bot_handoffs h LEFT JOIN bot_automations a ON a.id = h.task_id AND a.bot_id = h.source_id
    LEFT JOIN bots b ON b.id = h.target_id AND b.user_id = ?
    LEFT JOIN bot_mentions m ON m.request_id = h.request_id AND m.bot_id = b.id AND m.user_id = b.user_id
    LEFT JOIN sessions s ON s.session_id = h.source_session AND s.isArchived = 0
    LEFT JOIN sessions d ON d.session_id = m.session_id AND d.isArchived = 0
    WHERE h.source_id = ? ORDER BY h.rowid DESC`).all(user, id) as {
      id: string; targetId: string; requestId: string; sessionId: string | null; sourceSession: string | null;
      sourcePath: string | null; targetPath: string | null; prompt: string | null; name: string | null;
    }[];
  const receipts = rows.map(({ sourcePath, targetPath, ...row }) => {
    if (sourcePath !== home.home && path.basename(sourcePath ?? '') !== 'bot-' + row.id) row.sourceSession = null;
    if (!row.sessionId || targetPath !== path.join(path.dirname(home.home), row.targetId)) {
      return { ...row, sessionId: null, state: 'failed', reply: null };
    }
    return { ...row, ...botMentions.status(user, row.targetId, row.requestId) };
  });
  return { tasks: origins(id, home), receipts };
}

function checkIdle(id: string, sessionId: string) {
  const db = getConnection();
  if (chatRunRegistry.isProcessing(sessionId) || providerRuntimeService.hasBackgroundWork(sessionId) ||
    providerRuntimeService.getPendingApprovalsForSession(sessionId).length ||
    db.prepare(`SELECT 1 FROM bot_automations a LEFT JOIN bot_automation_runs r ON r.rule_id = a.id
      WHERE a.bot_id = ? AND (a.state = 'running' OR r.run_id IS NOT NULL)`).get(id) ||
    db.prepare(`SELECT 1 FROM bot_notices WHERE bot_id = ? AND worker_session = ?
      AND kind = 'decision' AND dismissed = 0`).get(id, sessionId)) conflict();
}

async function submit(user: number, id: string, review: Review) {
  const { taskId, revision, targetId, targetRevision, context } = review;
  const db = getConnection();
  const requestId = randomBytes(16).toString('hex');
  function verify(claimed = false) {
    const home = botsService.handoffHome(user, id);
    const [task] = origins(id, home, taskId);
    const receipt = db.prepare('SELECT request_id FROM bot_handoffs WHERE task_id = ?').get(taskId) as
      { request_id: string } | undefined;
    if (!task || task.revision !== revision || id === targetId ||
      (claimed ? receipt?.request_id !== requestId : receipt)) conflict();
    const target = botsService.handoffHome(user, targetId);
    if (target.revision !== targetRevision || !providerRuntimeService.hasRuntime(target.provider)) conflict();
    checkIdle(id, task.sessionId);
    if (home.sessionId !== task.sessionId) checkIdle(id, home.sessionId);
    checkIdle(targetId, target.sessionId);
    return { task, sessions: new Set([task.sessionId, home.sessionId, target.sessionId]) };
  }
  const { task, sessions } = verify();
  const activity = await Promise.all([...sessions].map(session => sessionsService.getExternalSessionActivity(session)));
  if (activity.some(Boolean)) conflict();
  const content = [`Task: ${task.prompt}`, 'Status: completed', 'Source: /session/' + encodeURIComponent(task.sessionId),
    ...(context ? ['Context: ' + context] : [])].join('\n');
  const result = await botMentions.submit(user, targetId, requestId, targetRevision, content, {
    // Commit the task claim, recipient session and mention together, or none of them.
    claim() {
      verify();
      db.prepare(`INSERT INTO bot_handoffs (task_id, source_id, source_session, target_id, request_id)
        VALUES (?, ?, ?, ?, ?)`).run(taskId, id, task.sessionId, targetId, requestId);
    },
    beforeRun() { verify(true); },
  });
  return { ...result, requestId, taskId };
}

/** Authenticated Bots routes expose reviewed task transfers and their durable receipts. */
export const botHandoffs = { list, submit };
