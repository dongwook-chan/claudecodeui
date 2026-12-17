import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry, type ProviderRuntimeGateway } from '@/modules/websocket/index.js';

import { startBotAutomations, stopBotAutomations } from '../index.js';
import { botAutomations } from '../services/bot-automations.service.js';
import { botsService } from '../services/bots.service.js';

const continuation = 'Continue the existing task from the last verified step. Reuse instructions, documents, and tool results already present in this conversation;';

async function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bots-restart-'));
  t.mock.method(os, 'homedir', () => root);
  t.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
  const previous = { DATABASE_PATH: process.env.DATABASE_PATH, CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME };
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.CODEX_SQLITE_HOME = root;
  writeFileSync(process.env.DATABASE_PATH, '');
  const history = new Database(path.join(root, 'thread_history_1.sqlite'));
  t.after(() => {
    stopBotAutomations();
    chatRunRegistry.clearAll();
    closeConnection();
    history.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  history.exec(`
    CREATE TABLE thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, first_user_item_id, final_agent_item_id);
    CREATE TABLE thread_items (thread_id, turn_id, item_id, item_type, item_json, created_at_ms);
  `);
  await initializeDatabase();
  const owner = Number(userDb.createUser('tester', 'hash').id);
  const bot = await botsService.create(owner, 'codex', { name: 'QA', role: 'Review', memory: '' });
  const session = bot.sessionId!;
  const sent: string[] = [];
  const runtime: ProviderRuntimeGateway = {
    abort: async () => false, steer: async () => false, stopBackgroundTask: async () => false,
    resolveToolApproval: () => assert.fail('No approvals'), askSideQuestion: async () => assert.fail('No side questions'),
    hasRuntime: () => true, hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [],
    run: async (_provider, command, _options, writer) => {
      sent.push(command);
      writer.send({ kind: 'complete', exitCode: 0 });
    },
  };
  async function restart() {
    stopBotAutomations();
    closeConnection();
    await initializeDatabase();
    startBotAutomations(runtime);
    await new Promise(resolve => setImmediate(resolve));
  }
  const notices = () => getConnection().prepare('SELECT kind, message, worker_session FROM bot_notices ORDER BY rowid')
    .all() as { kind: string; message: string; worker_session: string | null }[];
  function turn(thread: string, ordinal: number, prompt: string, answer: string, status = 'completed', at = Date.now()) {
    const id = 'turn-' + ordinal;
    history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, NULL, ?, ?)').run(thread, id, ordinal, status, 'user', 'final');
    const item = history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?)');
    item.run(thread, id, 'user', 'userMessage', JSON.stringify({ content: [{ text: prompt }] }), at);
    item.run(thread, id, 'final', 'agentMessage', JSON.stringify({ text: answer, phase: 'final_answer' }), at);
  }
  return { owner, bot, session, root, runtime, sent, notices, turn, restart, history };
}

test('no final reply must never turn the Home instruction into a successful result', async t => {
  const f = await fixture(t);
  const at = Date.now() + 10000;
  botAutomations.create(f.owner, f.bot.id, { kind: 'once', at, prompt: 'Original instruction' });
  await botAutomations.tick(f.runtime, at);
  await f.restart();
  assert.deepEqual(f.sent, ['Original instruction']);
  assert.equal(f.notices().length, 1);
  assert.notEqual(f.notices()[0].message, f.sent[0]);
  assert.equal(f.notices()[0].kind, 'failure');
});

async function legacyWorker(t: TestContext) {
  const f = await fixture(t);
  sessionsDb.createAppSession('worker', 'codex', path.join(f.root, 'repo-worktrees', 'bot-job'));
  sessionsDb.assignProviderSessionId('worker', 'thread');
  getConnection().prepare(`INSERT INTO bot_automations (id, bot_id, kind, prompt, minutes, next_at, worker_session, state, detail)
    VALUES ('job', ?, 'worker', 'Inspect', 0, 0, 'worker', 'running', 'bot/job')`).run(f.bot.id);
  const prompt = ['Review', 'Work only in this worktree. Report your result and checks here.',
    'If blocked on a user decision, start your final reply with NEEDS_YOU: followed by the question. Never use this for tool approvals.',
    'Inspect'].join('\n');
  return { ...f, prompt };
}

test('startup keeps the original completed worker answer even after another turn', async t => {
  const f = await legacyWorker(t);
  f.turn('thread', 1, f.prompt, 'Verified changes');
  f.turn('thread', 2, 'Another task', 'Unrelated answer');
  await f.restart();
  await f.restart();
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.notices(), [{ kind: 'worker', message: 'Verified changes', worker_session: 'worker' }]);
});

async function inFlight(t: TestContext, kind: 'once' | 'interval' = 'once') {
  const f = await fixture(t);
  const at = Date.now() + 301000;
  const prompt = 'Inspect the build';
  sessionsDb.assignProviderSessionId(f.session, 'home-thread');
  botAutomations.create(f.owner, f.bot.id, { kind, minutes: 5, at, prompt });
  let signalEntry!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { signalEntry = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  f.runtime.run = async (_provider, command) => {
    f.sent.push(command);
    signalEntry();
    await done;
  };
  const pending = botAutomations.tick(f.runtime, at);
  await Promise.race([entered, pending.then(() => assert.fail("Expected a provider dispatch"))]);
  const run = chatRunRegistry.getRun(f.session)!;
  const state = () => getConnection().prepare('SELECT state, enabled, next_at FROM bot_automations').get() as
    { state: string; enabled: number; next_at: number };
  const finish = async () => {
    release();
    await pending;
    await f.restart();
    assert.deepEqual(f.sent, [prompt]);
  };
  return { ...f, prompt, at, run, state, finish };
}

test('live Home turn remains attached through approval, duplicate start and concurrent settlement', async t => {
  const f = await inFlight(t, 'interval');
  let approval = true;
  f.runtime.getPendingApprovalsForSession = id => approval && id === f.session ? [{}] : [];
  await f.restart();
  startBotAutomations(f.runtime);
  assert.equal(botAutomations.list(f.owner, f.bot.id).approvals.length, 1);
  assert.equal(f.notices().length, 0);
  approval = false;
  await f.restart();
  assert.equal(f.state().state, 'running');
  assert.equal(f.notices().length, 0);
  f.run.writer.send({ kind: 'text', role: 'assistant', content: 'Build passed', responsePhase: 'final_answer' });
  f.run.writer.sendComplete({ exitCode: 0 });
  f.run.writer.sendComplete({ exitCode: 1 });
  // A queued message may take the registry slot before onRunSettled even fires.
  const other = chatRunRegistry.startRun({ appSessionId: f.session, provider: 'codex', providerSessionId: 'home-thread',
    connection: null, userId: f.owner })!;
  other.writer.send({ kind: 'text', role: 'assistant', content: 'Wrong turn' });
  other.writer.sendComplete({ exitCode: 0 });
  await Promise.all([botAutomations.tick(f.runtime), f.finish()]);
  assert.deepEqual(f.state(), { state: 'sent', enabled: 1, next_at: f.at + 300000 });
  assert.deepEqual(f.notices(), [{ kind: 'interval', message: 'Build passed', worker_session: f.session }]);
  assert.throws(() => botAutomations.list(f.owner + 1, f.bot.id), /Bot not found/);
  assert.deepEqual(botAutomations.activity(f.owner + 1), []);
});

test('a committed decision survives loss of the registry and late return from dispatch', async t => {
  const f = await inFlight(t);
  f.run.writer.send({ kind: 'text', role: 'assistant', content: 'NEEDS_YOU: Which target?' });
  f.run.writer.sendComplete({ exitCode: 0 });
  chatRunRegistry.clearAll();
  await f.restart();
  assert.deepEqual(f.notices(), [{ kind: 'decision', message: 'Which target?', worker_session: f.session }]);
  assert.equal(botAutomations.activity(f.owner)[0].decisions, 1);
  await f.finish();
  assert.equal(f.notices().length, 1);
  assert.equal(f.state().enabled, 0);
});

for (const pinned of [false, true]) {
  test('a lost transport reply recovers the ' + (pinned ? 'pinned' : 'first') + ' native result only once', async t => {
    const f = await inFlight(t);
    f.turn('home-thread', 1, f.prompt, 'Original terminal output');
    const db = getConnection();
    if (pinned) db.exec("UPDATE bot_automation_runs SET turn_id = 'turn-1'");
    f.run.writer.sendComplete({ exitCode: 1 });
    assert.deepEqual(db.prepare('SELECT thread_id, turn_id, outcome FROM bot_automation_runs').get(),
      { thread_id: 'home-thread', turn_id: pinned ? 'turn-1' : null, outcome: 'unknown' });
    chatRunRegistry.clearAll();
    await f.restart();
    await Promise.all([botAutomations.tick(f.runtime), f.finish()]);
    assert.deepEqual(f.notices(), [{ kind: 'once', message: 'Original terminal output', worker_session: f.session }]);
  });
}

test('a saved terminal reply takes precedence over native history after registry loss', async t => {
  const f = await inFlight(t);
  getConnection().exec("UPDATE bot_automation_runs SET outcome = 'completed', reply = 'Saved once'");
  f.turn('home-thread', 1, f.prompt, 'Other reply');
  chatRunRegistry.clearAll();
  await f.restart();
  await f.restart();
  await f.finish();
  assert.deepEqual(f.notices(), [{ kind: 'once', message: 'Saved once', worker_session: f.session }]);
});

test('an active native turn after transport loss stays pinned through approval and recovers its question', async t => {
  const f = await inFlight(t);
  f.turn('home-thread', 1, f.prompt, 'NEEDS_YOU: Which build?', 'inProgress');
  f.run.writer.sendComplete({ exitCode: 1 });
  chatRunRegistry.clearAll();
  f.runtime.hasBackgroundWork = id => id === f.session;
  await f.restart();
  assert.deepEqual(getConnection().prepare('SELECT turn_id, outcome FROM bot_automation_runs').get(),
    { turn_id: 'turn-1', outcome: 'unknown' });
  assert.equal((botAutomations.list(f.owner, f.bot.id).rules[0] as { homeSession: string }).homeSession, f.session);
  f.runtime.hasBackgroundWork = () => false;
  f.runtime.getPendingApprovalsForSession = id => id === f.session ? [{}] : [];
  f.history.exec("UPDATE thread_turns SET status = 'completed'");
  await f.restart();
  assert.equal(f.state().state, 'running');
  assert.deepEqual(f.notices(), []);
  f.runtime.getPendingApprovalsForSession = () => [];
  await Promise.all([botAutomations.tick(f.runtime), f.finish()]);
  assert.deepEqual(f.notices(), [{ kind: 'decision', message: 'Which build?', worker_session: f.session }]);
});

test('native Home recovery follows only the first new matching turn on the original session', async t => {
  const f = await inFlight(t);
  chatRunRegistry.clearAll();
  f.turn('home-thread', 1, f.prompt, 'Previous answer', 'completed', 1);
  f.turn('home-thread', 2, f.prompt, 'Correct answer');
  f.turn('home-thread', 3, f.prompt, 'Later answer');
  sessionsDb.createAppSession('replacement', 'codex', f.bot.homePath);
  getConnection().prepare('UPDATE bots SET session_id = ? WHERE id = ?').run('replacement', f.bot.id);
  await f.restart();
  await f.finish();
  assert.deepEqual(f.notices(), [{ kind: 'once', message: 'Correct answer', worker_session: f.session }]);
  const notice = botAutomations.list(f.owner, f.bot.id).notices[0] as { homeSession: string };
  assert.equal(notice.homeSession, f.session);
});

test('native worker stays in progress and recovers a decision once without another submission', async t => {
  const f = await legacyWorker(t);
  f.turn('thread', 1, f.prompt, 'NEEDS_YOU: Which patch?', 'inProgress');
  f.runtime.hasBackgroundWork = id => id === 'worker';
  await f.restart();
  assert.equal(f.notices().length, 0);
  f.history.exec("UPDATE thread_turns SET status = 'completed'");
  f.runtime.hasBackgroundWork = () => false;
  await Promise.all([botAutomations.tick(f.runtime), botAutomations.tick(f.runtime)]);
  await f.restart();
  assert.deepEqual(f.notices(), [{ kind: 'decision', message: 'Which patch?', worker_session: 'worker' }]);
  assert.equal(f.sent.length, 0);
});

test('the worker status after a quota failure also rejects commentary and echoed instructions', async t => {
  const f = await legacyWorker(t);
  f.turn('thread', 1, f.prompt, '', 'failed');
  f.history.exec("UPDATE thread_turns SET error_json = json_object('codexErrorInfo', 'usageLimitExceeded')");
  f.turn('thread', 2, continuation, 'Checking');
  const answer = f.history.prepare("UPDATE thread_items SET item_json = ? WHERE turn_id = 'turn-2' AND item_id = 'final'");
  answer.run(JSON.stringify({ text: 'Checking', phase: 'commentary' }));
  await f.restart();
  const status = () => botAutomations.activity(f.owner)[0].workers[0].status;
  assert.equal(status(), 'error');
  for (const text of [continuation, f.prompt]) {
    answer.run(JSON.stringify({ text, phase: 'final_answer' }));
    assert.equal(status(), 'error');
  }
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.notices().map(item => item.kind), ['workerFailure']);
});

for (const scenario of ['unconfirmed', 'wrong turn', 'wrong pin', 'wrong thread', 'later repeat', 'native commentary',
  'native echo', 'commentary', 'echo', 'aborted', 'disabled'] as const) {
  test('restart respects ' + scenario + ' without replaying a submitted instruction', async t => {
    const f = await inFlight(t);
    if (scenario === 'wrong turn') {
      f.turn('home-thread', 1, f.prompt, 'Stale', 'completed', 1);
      f.turn('home-thread', 2, 'Different request', 'Unrelated');
      f.turn('home-thread', 3, f.prompt, 'Repeated later');
    } else if (scenario === 'later repeat') {
      f.run.writer.sendComplete({ exitCode: 1 });
      f.turn('home-thread', 1, f.prompt, 'Resubmitted manually', 'completed', Date.now() + 1000);
    } else if (scenario === 'wrong pin' || scenario === 'wrong thread' || scenario.startsWith('native')) {
      f.turn('home-thread', 1, f.prompt, scenario === 'native echo' ? f.prompt : 'Not a confirmed answer');
      if (scenario === 'wrong pin') getConnection().exec("UPDATE bot_automation_runs SET turn_id = 'turn-2'");
      if (scenario === 'wrong thread') getConnection().exec("UPDATE bot_automation_runs SET thread_id = 'other'");
      if (scenario === 'native commentary') {
        f.history.exec("UPDATE thread_items SET item_json = json_set(item_json, '$.phase', 'commentary') WHERE item_id = 'final'");
      }
      f.run.writer.sendComplete({ exitCode: 1 });
    } else if (scenario === 'commentary' || scenario === 'echo') {
      f.run.writer.send({ kind: 'text', role: 'user', content: f.prompt });
      f.run.writer.send({ kind: 'text', role: 'assistant', content: scenario === 'echo' ? f.prompt : 'Checking',
        responsePhase: scenario === 'echo' ? 'final_answer' : 'commentary' });
      f.run.writer.sendComplete({ exitCode: 0 });
    } else if (scenario === 'aborted') {
      f.turn('home-thread', 1, f.prompt, 'Do not publish');
      f.run.writer.send({ kind: 'text', role: 'assistant', content: 'Partial' });
      f.run.writer.sendComplete({ exitCode: 0, aborted: true });
    } else if (scenario === 'disabled') {
      f.turn('home-thread', 1, f.prompt, 'Do not publish');
      getConnection().exec('UPDATE bot_automations SET enabled = 0');
    }
    chatRunRegistry.clearAll();
    await f.restart();
    await f.finish();
    assert.equal(f.state().enabled, 0);
    if (scenario === 'disabled' || scenario === 'aborted') {
      assert.equal(f.state().state, scenario === 'disabled' ? 'running' : 'interrupted');
      assert.deepEqual(f.notices(), []);
    } else {
      assert.equal(f.state().state, 'error');
      assert.equal(f.notices().length, 1);
      assert.equal(f.notices()[0].kind, 'failure');
      assert.equal(f.notices()[0].worker_session, f.session);
      assert.match(f.notices()[0].message, /could not be verified/);
    }
  });
}

test('only a pre-dispatch Home claim can be resumed after a crash', async t => {
  const f = await fixture(t);
  getConnection().prepare(`INSERT INTO bot_automations (id, bot_id, kind, prompt, minutes, next_at, state)
    VALUES ('unsent', ?, 'once', 'Not yet submitted', 0, 0, 'running')`).run(f.bot.id);
  getConnection().exec("INSERT INTO bot_automation_runs (rule_id, run_id, started_at) VALUES ('unsent', 'new', 1)");
  f.runtime.run = async (_, prompt, _options, writer) => {
    f.sent.push(prompt);
    writer.send({ kind: 'text', role: 'assistant', content: 'Delivered' });
    writer.send({ kind: 'complete', exitCode: 0 });
  };
  await f.restart();
  await f.restart();
  assert.deepEqual(f.sent, ['Not yet submitted']);
  assert.deepEqual(f.notices(), [{ kind: 'once', message: 'Delivered', worker_session: f.session }]);
});

test('only explicit resolution releases a scheduled Home after a decision, without blocking other bots', async t => {
  const f = await inFlight(t, 'interval');
  f.run.writer.send({ kind: 'text', role: 'assistant', content: 'NEEDS_YOU: Which release?' });
  f.run.writer.sendComplete({ exitCode: 0 });
  await f.finish();
  const scheduled = f.state();
  const { id } = botAutomations.list(f.owner, f.bot.id).notices[0] as { id: string };
  assert.throws(() => botAutomations.dismiss(f.owner + 1, f.bot.id, id, true), /Bot not found/);
  botAutomations.dismiss(f.owner, f.bot.id, id);
  await botAutomations.tick(f.runtime, scheduled.next_at);
  await f.restart();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.state(), scheduled);
  assert.deepEqual(f.notices(), [{ kind: 'decision', message: 'Which release?', worker_session: f.session }]);

  const other = await botsService.create(f.owner, 'codex', { name: 'Other', role: 'Review', memory: '' });
  botAutomations.create(f.owner, other.id, { kind: 'once', at: scheduled.next_at, prompt: 'Other job' });
  f.runtime.run = async (_, command, _options, writer) => {
    f.sent.push(command);
    writer.send({ kind: 'text', role: 'assistant', content: 'Done' });
    writer.send({ kind: 'complete', exitCode: 0 });
  };
  await botAutomations.tick(f.runtime, scheduled.next_at);
  assert.deepEqual(f.sent, [f.prompt, 'Other job']);
  botAutomations.dismiss(f.owner, f.bot.id, id, true);
  await f.restart();
  await botAutomations.tick(f.runtime, scheduled.next_at);
  await f.restart();
  assert.deepEqual(f.sent, [f.prompt, 'Other job', f.prompt]);
  assert.deepEqual(f.notices().map(n => [n.kind, n.worker_session]), [
    ['decision', f.session], ['once', other.sessionId], ['interval', f.session],
  ]);
});

async function quotaFailure(t: TestContext, transportEnded = true) {
  const f = await inFlight(t);
  f.turn('home-thread', 1, f.prompt, '', 'failed');
  f.history.exec("UPDATE thread_turns SET error_json = json_object('codexErrorInfo', 'usageLimitExceeded')");
  if (transportEnded) f.run.writer.sendComplete({ exitCode: 1 });
  chatRunRegistry.clearAll();
  return f;
}

for (const decision of [false, true]) {
  test('a queued quota continuation returns one ' + (decision ? 'decision' : 'answer') + ' without resending', async t => {
    const f = await quotaFailure(t, decision);
    t.mock.method(sessionsService, 'getExternalSessionActivity', async (id: string) => id === f.session ? { queued: true } : null);
    await f.restart();
    await f.restart();
    assert.equal(f.state().state, 'running');
    assert.deepEqual(f.notices(), []);
    assert.deepEqual(getConnection().prepare('SELECT thread_id, turn_id FROM bot_automation_runs').get(),
      { thread_id: 'home-thread', turn_id: 'turn-1' });
    f.turn('home-thread', 2, continuation, decision ? 'NEEDS_YOU: Which release?' : 'Resumed answer');
    f.turn('home-thread', 3, 'Manual', 'Unrelated');
    await Promise.all([botAutomations.tick(f.runtime), f.finish()]);
    assert.deepEqual(f.notices(), [{ kind: decision ? 'decision' : 'once',
      message: decision ? 'Which release?' : 'Resumed answer', worker_session: f.session }]);
  });
}

for (const scenario of ['queue gone', 'unrelated activity', 'manual turn', 'wrong pin', 'interrupted',
  'started during lookup', 'completed during lookup']) {
  test('quota recovery respects ' + scenario, async t => {
    const f = await quotaFailure(t);
    let queued = true;
    t.mock.method(sessionsService, 'getExternalSessionActivity', async () => {
      if (queued) return { queued: true };
      if (scenario === 'unrelated activity') return { external: true };
      if (scenario === 'started during lookup') {
        f.turn('home-thread', 2, continuation, 'Finished', 'inProgress');
        return { external: true };
      }
      if (scenario === 'completed during lookup') f.turn('home-thread', 2, continuation, 'Finished');
      return null;
    });
    await f.restart();
    assert.equal(f.state().state, 'running');
    if (scenario === 'manual turn') {
      f.turn('home-thread', 2, 'Manual', 'Unrelated');
      f.turn('home-thread', 3, continuation, 'Not the original job');
    } else if (scenario === 'wrong pin') {
      getConnection().exec("UPDATE bot_automation_runs SET turn_id = 'turn-2'");
      f.turn('home-thread', 2, continuation, 'Wrong pin');
    } else if (scenario === 'interrupted') {
      f.turn('home-thread', 2, continuation, 'Partial', 'interrupted');
    } else queued = false;
    await botAutomations.tick(f.runtime);
    if (scenario === 'started during lookup') {
      assert.equal(f.state().state, 'running');
      assert.deepEqual(f.notices(), []);
      f.history.exec("UPDATE thread_turns SET status = 'completed' WHERE turn_id = 'turn-2'");
      await botAutomations.tick(f.runtime);
    }
    await f.finish();
    if (scenario === 'interrupted') {
      assert.equal(f.state().state, 'interrupted');
      assert.deepEqual(f.notices(), []);
    } else if (scenario === 'completed during lookup' || scenario === 'started during lookup') {
      assert.deepEqual(f.notices(), [{ kind: 'once', message: 'Finished', worker_session: f.session }]);
    } else {
      assert.equal(f.state().state, 'error');
      assert.deepEqual(f.notices().map(n => n.kind), ['failure']);
    }
  });
}

for (const scenario of ['confirmed', 'unconfirmed', 'foreign session']) {
  test('recovery never substitutes a new Home after session deletion: ' + scenario, async t => {
    const f = await inFlight(t);
    if (scenario !== 'unconfirmed') {
      f.run.writer.send({ kind: 'text', role: 'assistant', content: 'Saved answer', responsePhase: 'final_answer' });
      f.run.writer.sendComplete({ exitCode: 0 });
    }
    chatRunRegistry.clearAll();
    sessionsDb.deleteSessionById(f.session);
    const replacement = await botsService.open(f.owner, f.bot.id, false);
    assert.ok(replacement.sessionId && replacement.sessionId !== f.session);
    if (scenario === 'foreign session') {
      sessionsDb.createAppSession('foreign', 'codex', path.join(f.root, 'unrelated'));
      getConnection().exec("UPDATE bot_automation_runs SET session_id = 'foreign'");
    }
    await f.restart();
    await f.finish();
    assert.equal(f.notices().length, 1);
    assert.equal(f.notices()[0].kind, scenario === 'confirmed' ? 'once' : 'failure');
    if (scenario === 'confirmed') assert.equal(f.notices()[0].message, 'Saved answer');
    assert.equal(f.notices()[0].worker_session, null);
    const notice = botAutomations.list(f.owner, f.bot.id).notices[0] as { homeSession: string | null };
    assert.equal(notice.homeSession, null);
    assert.deepEqual(botAutomations.activity(f.owner + 1), []);
    assert.throws(() => botAutomations.list(f.owner + 1, f.bot.id), /Bot not found/);
  });
}
