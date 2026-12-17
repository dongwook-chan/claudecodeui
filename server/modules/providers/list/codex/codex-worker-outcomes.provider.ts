import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

type Turn = {
  status: string;
  error: string | null;
  prompt: string | null;
  answer: string | null;
};

// AgentX opens a new turn in the original thread after a quota failure.
const CONTINUATION = 'Continue the existing task from the last verified step. Reuse instructions, documents, and tool results already present in this conversation;';

// Older native rows have no phase. An explicit commentary item is never a
// final answer, including on the display-only path after a quota failure.
const FINAL_ANSWER = `CASE WHEN coalesce(json_extract(a.item_json, '$.phase'), 'final_answer') = 'final_answer'
  THEN json_extract(a.item_json, '$.text') END`;

/** Bots uses this read-only projection for display. It never acknowledges a delivery or retries work. */
export function codexWorkerOutcomes(threadIds: string[]) {
  const outcomes = new Map<string, 'sent' | 'stopped' | 'decision'>();
  if (!threadIds.length) return outcomes;
  const home = process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  let db: Database.Database | undefined;
  try {
    db = new Database(path.join(home, 'thread_history_1.sqlite'), { readonly: true, fileMustExist: true, timeout: 25 });
    const turns = db.prepare<[string], Turn>(`
      SELECT t.status, json_extract(t.error_json, '$.codexErrorInfo') AS error,
        substr(trim(json_extract(u.item_json, '$.content[0].text')), 1, 200) AS prompt,
        substr(trim(${FINAL_ANSWER}), 1, 200) AS answer
      FROM thread_turns t
      LEFT JOIN thread_items u ON u.thread_id = t.thread_id AND u.turn_id = t.turn_id
        AND u.item_id = t.first_user_item_id AND u.item_type = 'userMessage'
      LEFT JOIN thread_items a ON a.thread_id = t.thread_id AND a.turn_id = t.turn_id
        AND a.item_id = t.final_agent_item_id AND a.item_type = 'agentMessage'
      WHERE t.thread_id = ? ORDER BY t.rollout_ordinal LIMIT 16`);
    for (const id of threadIds) {
      // Each delegated worker owns a fresh thread. Never attribute a later manual chat to the job.
      const history = turns.all(id);
      for (let index = 1; index < history.length; index++) {
        const previous = history[index - 1];
        const turn = history[index];
        if (previous.status !== 'failed' || previous.error !== 'usageLimitExceeded'
          || !turn.prompt?.startsWith(CONTINUATION)) break;
        if (turn.status === 'interrupted') outcomes.set(id, 'stopped');
        if (turn.status === 'completed' && turn.answer?.trim() &&
          turn.answer !== turn.prompt && turn.answer !== history[0].prompt) {
          const question = turn.answer.trim().startsWith('NEEDS_YOU:');
          if (!question || index === history.length - 1) outcomes.set(id, question ? 'decision' : 'sent');
        }
      }
    }
  } catch {
    // Unavailable, locked or older projections must leave the recorded result intact.
  } finally {
    db?.close();
  }
  return outcomes;
}

/** Bots recovers only the first native turn of a fresh worker or the first Home turn after dispatch. */
export function codexAutomationTurn(thread: string, since: number | null, matches: (prompt: string, createdAt: number) => boolean) {
  const home = process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  let db: Database.Database | undefined;
  try {
    db = new Database(path.join(home, 'thread_history_1.sqlite'), { readonly: true, fileMustExist: true, timeout: 25 });
    // Never search for a matching prompt further down the thread. A later manual
    // turn can repeat the very same instruction. Only follow known quota resumes.
    const turns = db.prepare<unknown[], Turn & { id: string; createdAt: number }>(`
      SELECT t.turn_id AS id, t.status, json_extract(t.error_json, '$.codexErrorInfo') AS error,
        u.created_at_ms AS createdAt,
        CASE WHEN json_array_length(u.item_json, '$.content') = 1
          THEN json_extract(u.item_json, '$.content[0].text') END AS prompt,
        ${FINAL_ANSWER} AS answer
      FROM thread_turns t
      LEFT JOIN thread_items u ON u.thread_id = t.thread_id AND u.turn_id = t.turn_id
        AND u.item_id = t.first_user_item_id AND u.item_type = 'userMessage'
      LEFT JOIN thread_items a ON a.thread_id = t.thread_id AND a.turn_id = t.turn_id
        AND a.item_id = t.final_agent_item_id AND a.item_type = 'agentMessage'
      WHERE t.thread_id = ? ${since === null ? '' : 'AND u.created_at_ms >= ?'}
      ORDER BY t.rollout_ordinal LIMIT 16`).iterate(...(since === null ? [thread] : [thread, since]));
    let original: string | undefined;
    for (const turn of turns) {
      if (!turn.id || typeof turn.prompt !== 'string' ||
        !(original ? turn.prompt.startsWith(CONTINUATION) : matches(turn.prompt, turn.createdAt))) return;
      original ??= turn.id;
      if (turn.status === 'failed' && turn.error === 'usageLimitExceeded') continue;
      const reply = turn.status === 'completed' && typeof turn.answer === 'string' ? turn.answer.trim() : '';
      return { id: original, status: turn.status, reply: reply !== turn.prompt.trim() ? reply : '' };
    }
    // The matching chain ends at a quota failure. Only the session queue
    // can establish that a continuation is still pending.
    if (original) return { id: original, status: 'quota', reply: '' };
  } catch {
    // Missing/locked or old projections cannot establish delivery.
  } finally {
    db?.close();
  }
}
