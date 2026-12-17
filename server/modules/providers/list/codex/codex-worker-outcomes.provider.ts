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
        substr(json_extract(u.item_json, '$.content[0].text'), 1, 200) AS prompt,
        substr(trim(json_extract(a.item_json, '$.text')), 1, 200) AS answer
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
        if (turn.status === 'completed' && turn.answer?.trim()) {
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
