import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { codexWorkerOutcomes } from '@/modules/providers/list/codex/codex-worker-outcomes.provider.js';

test('quota recovery uses only automatic continuations of the delegated thread', (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'worker-history-'));
  const original = process.env.CODEX_SQLITE_HOME;
  process.env.CODEX_SQLITE_HOME = home;
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_SQLITE_HOME;
    else process.env.CODEX_SQLITE_HOME = original;
    rmSync(home, { recursive: true, force: true });
  });
  const id = 'worker';
  const read = () => codexWorkerOutcomes([id]).get(id);
  assert.equal(read(), undefined);
  const db = new Database(path.join(home, 'thread_history_1.sqlite'));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, first_user_item_id, final_agent_item_id);
    CREATE TABLE thread_items (thread_id, turn_id, item_id, item_type, item_json);
    INSERT INTO thread_turns VALUES ('worker', 'one', 1, 'failed', '{"codexErrorInfo":"usageLimitExceeded"}', 'ask', NULL);
    INSERT INTO thread_turns VALUES ('worker', 'two', 2, 'completed', NULL, 'resume', 'final');
    INSERT INTO thread_items VALUES ('worker', 'two', 'resume', 'userMessage', '{}');
    INSERT INTO thread_items VALUES ('other', 'two', 'final', 'agentMessage', '{"text":"Other reply"}');
  `);
  const prompt = 'Continue the existing task from the last verified step. Reuse instructions, documents, and tool results already present in this conversation;';
  const ask = (text: string) => db.prepare("UPDATE thread_items SET item_json = ? WHERE item_id = 'resume'")
    .run(JSON.stringify({ content: [{ type: 'text', text }] }));
  ask(prompt);
  assert.equal(read(), undefined);
  db.exec(`INSERT INTO thread_items VALUES ('worker', 'two', 'final', 'agentMessage', '{"text":"Done"}')`);
  assert.equal(read(), 'sent');
  ask('Start a different task');
  assert.equal(read(), undefined);
  ask(prompt);
  db.exec(`UPDATE thread_items SET item_json = '{"text":"NEEDS_YOU: Which branch?"}' WHERE item_id = 'final'`);
  assert.equal(read(), 'decision');
  db.exec("UPDATE thread_turns SET status = 'interrupted' WHERE turn_id = 'two'");
  assert.equal(read(), 'stopped');
  db.exec("UPDATE thread_turns SET error_json = NULL WHERE turn_id = 'one'");
  assert.equal(read(), undefined);
});
