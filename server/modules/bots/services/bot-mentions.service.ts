import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import { AppError, finalAssistantReply } from '@/shared/index.js';

import { botsService } from './bots.service.js';

function status(user: number, id: string, requestId: string) {
  const row = getConnection().prepare(`SELECT m.session_id AS sessionId, m.state, m.reply FROM bot_mentions m
    JOIN bots b ON m.bot_id = b.id AND b.user_id = m.user_id
    WHERE m.user_id = ? AND m.bot_id = ? AND m.request_id = ?`).get(user, id, requestId) as
    { sessionId: string | null; state: string; reply: string | null } | undefined;
  if (!row) throw new AppError('Request not found.', { statusCode: 404, code: 'MENTION_NOT_FOUND' });
  // A restart or replacement turn must never dispatch again or supply its own reply.
  const live = row.sessionId ? chatRunRegistry.getRun(row.sessionId) : null;
  if (row.state === 'running' && (live?.status !== 'running' || live.tracking?.id !== requestId)) {
    row.state = 'failed';
  }
  return row;
}

async function submit(user: number, id: string, requestId: string, revision: string, content: string,
  handoff?: { claim: () => void; beforeRun: () => void }) {
  const bot = botsService.mentionTarget(user, id, revision);
  const sessionId = await botsService.startSideChat(user, id, bot.provider, '@' + bot.name + ' · ' + content.slice(0, 60),
    undefined, { requestId, revision, claim: handoff?.claim });
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) throw new AppError('Side chat unavailable.', { statusCode: 409, code: 'BOT_CHANGED' });
  const db = getConnection();
  function finish(reply: string | null) {
    if (!db.open) return;
    const preview = reply && reply.length > 4000 ? reply.slice(0, 4000) + '…' : reply;
    db.prepare(`UPDATE bot_mentions SET state = ?, reply = ?
      WHERE user_id = ? AND request_id = ? AND session_id = ? AND state = 'running'`)
      .run(reply ? 'completed' : 'failed', preview, user, requestId, sessionId);
  }
  // Scope tracking to this turn, including when the user opens the side chat mid-run.
  void runDetachedChatTurn({
    userId: user, sessionId, content, options: { model: session.model, effort: session.effort },
  }, {
    runtime: {
      ...providerRuntimeService,
      run(provider, command, options, writer) {
        // The gateway awaits an activity check before launch. Revalidate across that gap.
        botsService.mentionTarget(user, id, revision);
        const current = sessionsDb.getSessionById(sessionId);
        if (!current || current.isArchived || current.provider_session_id || current.provider !== bot.provider ||
          current.project_path !== session.project_path || current.provider_project_path !== session.provider_project_path) {
          throw new Error('Side chat changed');
        }
        handoff?.beforeRun();
        return providerRuntimeService.run(provider, command, options, writer);
      },
    },
    tracking: { id: requestId, complete: events => finish(finalAssistantReply(events)) },
  }).then(() => finish(null), () => finish(null));
  return { sessionId };
}

/** Bots routes and task handoffs start a single reviewed side chat and read its own terminal result. */
export const botMentions = { submit, status };
