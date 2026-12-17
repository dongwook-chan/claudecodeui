import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { closeConnection, getConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { AppError, createCompleteMessage, createNormalizedMessage } from '@/shared/index.js';

test('bot homes survive restarts and fresh chats without overwriting edits or deleting history', async (t) => {
  const root = await mkdtemp(path.join(process.env.WORKSPACES_ROOT || os.homedir(), '.cloudcli-bots-test-'));
  const previousPath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  t.mock.method(os, 'homedir', () => root);
  t.after(async () => {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });
  // An existing empty file prevents the legacy database migration from copying local data.
  await writeFile(process.env.DATABASE_PATH, '', { flag: 'wx' });
  const { botsRoutes } = await import('@/modules/bots/index.js');
  await initializeDatabase();
  const owner = Number(userDb.createUser('reviewer', 'hash').id);
  const app = express();
  app.use(express.json());
  app.use('/api/bots', (req, _res, next) => {
    Object.assign(req, { user: { id: Number(req.headers['x-user']) } });
    next();
  }, botsRoutes);
  app.use((error: AppError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ error: error.code });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots`;
  // Only the loopback test client may use the real transport.
  const localFetch = globalThis.fetch;
  const external = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected external request'); });
  type BotResponse = { id: string; name: string; sessionId: string; role: string; memory: string; projectIds: string[] };
  async function call<T = BotResponse>(method: string, url = '', body?: unknown, status = 200, user = owner) {
    const response = await localFetch(base + url, {
      method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-user': String(user) },
    });
    const payload = await response.json() as { data: T };
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload.data;
  }

  const profile = { name: 'Reviewer', provider: 'codex', role: 'Review releases', memory: 'Prefer small patches' };
  await call('GET', '', undefined, 401, 0);
  await call('POST', '', { ...profile, name: '  ' }, 400);
  await call('POST', '', { ...profile, provider: 'unknown' }, 400);
  for (const provider of ['claude', 'cursor', 'opencode', 'antigravity']) {
    const other = await call('POST', '', { ...profile, provider }, 201);
    assert.equal(sessionsDb.getSessionById(other.sessionId)?.provider, provider);
    await call('DELETE', '/' + other.id);
  }
  const { providerModelsService } = await import('@/modules/providers/index.js');
  const catalog = await providerModelsService.getProviderModels('codex');
  const model = catalog.OPTIONS.find((item) =>
    ['high', 'low'].every((level) => item.effort?.values.some((entry) => entry.value === level)))?.value;
  assert.ok(model);
  await call('POST', '', { ...profile, model: 'not-a-model' }, 400);
  await call('POST', '', { ...profile, model, effort: 'unsupported' }, 400);
  await t.test('mentions run only a reviewed request, once, in an owned and unchanged side chat', async (t) => {
    const { providerRuntimeService, sessionsService } = await import('@/modules/providers/index.js');
    const { chatRunRegistry } = await import('@/modules/websocket/index.js');
    t.after(() => chatRunRegistry.clearAll());
    const activity = t.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const run = t.mock.method(providerRuntimeService, 'run', async (...args: Parameters<typeof providerRuntimeService.run>) => {
      const [, text, , writer] = args;
      writer.send({ kind: 'text', role: 'assistant', content: 'Progress', responsePhase: 'commentary' });
      if (text === 'Fail') {
        writer.send({ kind: 'complete', exitCode: 1 });
        return;
      }
      await hold;
      writer.send({ kind: 'text', role: 'assistant', content: 'Answer', responsePhase: 'final_answer' });
      writer.send({ kind: 'complete', exitCode: 0 });
    });
    const make = () => call<BotResponse & { mentionRevision: string; provider: string }>('POST', '', { ...profile, model, effort: 'low' }, 201);
    const target = await make();
    const twin = await make();
    const path = '/' + target.id + '/mentions';
    const body = { requestId: 'a'.repeat(32), revision: target.mentionRevision, content: 'Only this\n@other' };
    const result = path + '/' + body.requestId;
    await call('POST', path, body, 401, 0);
    await call('POST', path, body, 404, owner + 1);
    await call('POST', '/' + twin.id + '/mentions', body, 409);
    for (const extra of [{ content: '  ' }, { content: 1 }, { requestId: '' }, { revision: '' }, { attachments: [] },
      { sessionId: 'wrong' }, { options: {} }, { messages: [] }, { userId: owner + 1 }]) {
      await call('POST', path, { ...body, ...extra }, 400);
    }
    assert.equal(run.mock.callCount(), 0);
    const responses = await Promise.all([1, 2].map(() => localFetch(base + path, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-user': String(owner) },
    })));
    assert.deepEqual(responses.map(r => r.status).sort(), [202, 409]);
    const { data: { sessionId } } = await responses.find(r => r.status === 202)!.json() as { data: BotResponse };
    assert.equal(run.mock.callCount(), 1);
    assert.notEqual(sessionId, target.sessionId);
    assert.equal((await call<unknown[]>('GET', '/' + target.id + '/chats')).length, 2);
    const [provider, text, options] = run.mock.calls[0].arguments;
    assert.equal(provider, target.provider);
    assert.equal(text, body.content);
    const home = sessionsDb.getSessionById(target.sessionId)!.project_path;
    assert.deepEqual(options, { sessionId, cwd: home, projectPath: home, model, effort: 'low',
      attachments: [], images: [], files: [], skipPermissions: true, permissionMode: 'bypassPermissions',
      toolsSettings: { skipPermissions: true } });
    assert.deepEqual(await call('GET', result), { sessionId, state: 'running', reply: null });
    await call('GET', result, undefined, 404, owner + 1);
    await call('GET', '/' + twin.id + '/mentions/' + body.requestId, undefined, 404);
    release();
    await new Promise(resolve => setImmediate(resolve));
    const answer = { sessionId, state: 'completed', reply: 'Answer' };
    assert.deepEqual(await call('GET', result), answer);
    const fail = { ...body, content: 'Fail', requestId: 'b'.repeat(32) };
    const failed = await call('POST', path, fail, 202);
    assert.deepEqual(await call('GET', path + '/' + fail.requestId), { sessionId: failed.sessionId, state: 'failed', reply: null });
    assert.deepEqual(await call('GET', result), answer);
    await call('POST', path, fail, 409);
    const changed = { ...body, requestId: 'c'.repeat(32) };
    let resume!: () => void;
    activity.mock.mockImplementationOnce(() => new Promise<null>(resolve => { resume = () => resolve(null); }));
    const pending = await call('POST', path, changed, 202);
    const settings = await call('GET', '/' + target.id);
    await call('PUT', '/' + target.id, { ...settings, role: 'Changed' });
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await call('GET', path + '/' + changed.requestId), { sessionId: pending.sessionId, state: 'failed', reply: null });
    await call('POST', path, { ...body, requestId: 'd'.repeat(32) }, 409);
    await call('DELETE', '/' + target.id);
    await call('POST', path, body, 404);
    await call('GET', result, undefined, 404);
    await call('DELETE', '/' + twin.id);
    assert.equal(run.mock.callCount(), 2);
  });

  await t.test('a completed task is handed off once from its original bot, even after response loss', async t => {
    const { botAutomations } = await import('../services/bot-automations.service.js');
    const { providerRuntimeService, sessionsService } = await import('@/modules/providers/index.js');
    const { chatRunRegistry } = await import('@/modules/websocket/index.js');
    t.after(() => chatRunRegistry.clearAll());
    const activity = t.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const run = t.mock.method(providerRuntimeService, 'run', async (...args: Parameters<typeof providerRuntimeService.run>) => {
      const [, text, , writer] = args;
      if (text.includes('Fail')) return writer.send({ kind: 'complete', exitCode: 1 });
      await hold;
      writer.send({ kind: 'text', role: 'assistant', content: 'Received', responsePhase: 'final_answer' });
      writer.send({ kind: 'complete', exitCode: 0 });
    });
    const second = Number(userDb.createUser('second', 'hash').id);
    const make = (user = owner) => call<BotResponse & { mentionRevision: string; homePath: string }>(
      'POST', '', { ...profile, model, effort: 'low' }, 201, user);
    const source = await make();
    const target = await make();
    const other = await make();
    const foreign = await make(second);
    const path = '/' + source.id + '/handoffs';
    type Board = {
      tasks: { id: string; sessionId: string; prompt: string; revision: string }[];
      receipts: { id: string; requestId: string; sessionId: string | null; state: string; reply: string | null }[];
    };
    const read = () => call<Board>('GET', path);
    async function complete(prompt: string) {
      const at = Date.now() + 10000;
      const data = await call<{ rules: { id: string }[] }>('POST', '/' + source.id + '/automations', { kind: 'once', at, prompt }, 201);
      await botAutomations.tick(providerRuntimeService, at, async (input, { tracking }) => {
        assert.equal(input.sessionId, source.sessionId);
        tracking!.complete([
          createNormalizedMessage({ kind: 'text', role: 'assistant', content: 'Private result', provider: 'codex' }),
          createCompleteMessage({ exitCode: 0, provider: 'codex' }),
        ]);
        return { started: true, error: null };
      });
      const task = (await read()).tasks.find(row => row.id === data.rules[0].id);
      assert.ok(task);
      assert.equal(task.sessionId, source.sessionId);
      assert.equal(task.prompt, prompt);
      return { taskId: task.id, revision: task.revision, targetId: target.id, targetRevision: target.mentionRevision,
        context: 'Only this', confirmed: true };
    }
    const body = await complete('Check @another');
    await call('GET', path, undefined, 404, second);
    await call('POST', path, body, 401, 0);
    await call('POST', path, body, 404, second);
    await call('POST', path, { ...body, targetId: foreign.id, targetRevision: foreign.mentionRevision }, 404);
    await call('POST', path, { ...body, targetId: source.id, targetRevision: source.mentionRevision }, 409);
    await call('POST', path, { ...body, targetId: other.id }, 409);
    await call('POST', '/' + other.id + '/handoffs', body, 409);
    for (const extra of [{ content: 'forged' }, { messages: [] }, { attachments: [] }, { confirmed: false },
      { context: 'x'.repeat(1001) }, { userId: second }]) {
      await call('POST', path, { ...body, ...extra }, 400);
    }
    const db = getConnection();
    const update = db.prepare('UPDATE bot_automations SET prompt = ? WHERE id = ?');
    update.run('Changed', body.taskId);
    await call('POST', path, body, 409);
    update.run('Check @another', body.taskId);
    const state = db.prepare('UPDATE bot_automations SET state = ? WHERE id = ?');
    state.run('running', body.taskId);
    await call('POST', path, body, 409);
    state.run('sent', body.taskId);
    const original = chatRunRegistry.startRun({ appSessionId: source.sessionId, provider: 'codex',
      providerSessionId: null, connection: null, userId: owner });
    assert.ok(original);
    await call('POST', path, body, 409);
    assert.equal(chatRunRegistry.getRun(source.sessionId), original);
    chatRunRegistry.completeRunIfCurrent(original, { exitCode: 0 });
    activity.mock.mockImplementationOnce(async () => ({
      sessionId: source.sessionId, provider: 'codex', startedAt: 1, lastSeq: 0, queued: true,
    } as const));
    await call('POST', path, body, 409);
    const busy = t.mock.method(providerRuntimeService, 'hasBackgroundWork', (id: string) => id === source.sessionId);
    await call('POST', path, body, 409);
    busy.mock.restore();
    const approval = t.mock.method(providerRuntimeService, 'getPendingApprovalsForSession', (id: string) =>
      id === target.sessionId ? [{}] : []);
    await call('POST', path, body, 409);
    approval.mock.restore();
    assert.equal(run.mock.callCount(), 0);
    assert.deepEqual((await read()).receipts, []);
    const history = (await call<BotResponse[]>('GET', '/' + target.id + '/chats')).length;
    db.exec("CREATE TEMP TRIGGER fail_claim BEFORE INSERT ON bot_handoffs BEGIN SELECT RAISE(ABORT, 'test'); END");
    await call('POST', path, body, 500);
    db.exec('DROP TRIGGER fail_claim');
    assert.equal((await call<BotResponse[]>('GET', '/' + target.id + '/chats')).length, history);
    assert.equal(run.mock.callCount(), 0);
    const responses = await Promise.all([body, { ...body, targetId: other.id, targetRevision: other.mentionRevision }]
      .map(data => localFetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': String(owner) },
        body: JSON.stringify(data) })));
    assert.deepEqual(responses.map(r => r.status).sort(), [202, 409]);
    const winner = responses[0].status === 202 ? target : other;
    // Discard both responses. The source alone must recover the exact receipt.
    const { tasks, receipts: [receipt] } = await read();
    assert.deepEqual(tasks, []);
    assert.equal(receipt.id, body.taskId);
    assert.equal(receipt.state, 'running');
    await call('GET', path, undefined, 404, second);
    await call('GET', '/' + winner.id + '/mentions/' + receipt.requestId, undefined, 404, second);
    assert.ok(receipt.sessionId && receipt.sessionId !== winner.sessionId);
    assert.ok((await call<BotResponse[]>('GET', '/' + winner.id + '/chats')).some(row => row.sessionId === receipt.sessionId));
    assert.equal(run.mock.callCount(), 1);
    const [provider, text, options] = run.mock.calls[0].arguments;
    assert.equal(provider, 'codex');
    assert.equal(text, 'Task: Check @another\nStatus: completed\nSource: /session/' + source.sessionId + '\nContext: Only this');
    assert.equal(options.cwd, winner.homePath);
    assert.equal(options.sessionId, receipt.sessionId);
    assert.equal(options.model, model);
    assert.deepEqual(options.attachments, []);
    assert.deepEqual(options.files, []);
    assert.deepEqual(options.images, []);
    await call('POST', path, body, 409);
    for (const taskId of [body.taskId, receipt.sessionId, receipt.requestId]) {
      await call('POST', '/' + winner.id + '/handoffs', { ...body, taskId, targetId: source.id,
        targetRevision: source.mentionRevision }, 409);
    }
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual((await read()).receipts[0], { ...receipt, state: 'completed', reply: 'Received' });
    assert.equal((await call<BotResponse>('GET', '/' + source.id)).sessionId, source.sessionId);
    assert.equal((await call<BotResponse>('GET', '/' + target.id)).sessionId, target.sessionId);
    const failed = await complete('Fail');
    await call('POST', path, failed, 202);
    assert.equal((await read()).receipts.find(row => row.id === failed.taskId)?.state, 'failed');
    await call('POST', path, failed, 409);
    const deleted = await complete('Removed');
    await call('PUT', '/' + source.id + '/automations/' + deleted.taskId, { action: 'remove' });
    await call('POST', path, deleted, 409);
    const changed = await complete('Stale');
    activity.mock.mockImplementationOnce(async () => { update.run('Different', changed.taskId); return null; });
    await call('POST', path, changed, 409);
    const late = await complete('During gateway check');
    let resume!: () => void;
    activity.mock.mockImplementation(async (session: string) => {
      if (session !== source.sessionId && session !== target.sessionId) {
        await new Promise<void>(resolve => { resume = resolve; });
      }
      return null;
    });
    await call('POST', path, late, 202);
    update.run('Replaced', late.taskId);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await read()).receipts.find(row => row.id === late.taskId)?.state, 'failed');
    const removedTarget = await complete('Target removed');
    await call('DELETE', '/' + target.id);
    await call('POST', path, removedTarget, 404);
    await call('POST', path, body, 409);
    assert.equal(run.mock.callCount(), 2);
    closeConnection();
    await initializeDatabase();
    const persisted = await read();
    assert.equal(persisted.receipts.find(row => row.id === failed.taskId)?.sessionId, null);
    assert.ok(!persisted.tasks.some(row => row.id === body.taskId));
    await call('POST', path, { ...body, targetId: other.id, targetRevision: other.mentionRevision }, 409);
    assert.equal(run.mock.callCount(), 2);
    await call('DELETE', '/' + source.id);
    await call('DELETE', '/' + other.id);
    await call('DELETE', '/' + foreign.id, undefined, 200, second);
  });

  await t.test('Home agent changes are reviewed, atomic and preserve original chat and automation targets', async t => {
    const { providerRuntimeService, sessionsService } = await import('@/modules/providers/index.js');
    const { chatRunRegistry, runDetachedChatTurn } = await import('@/modules/websocket/index.js');
    const { scheduledMessagesDb } = await import('@/modules/database/index.js');
    const { botAutomations } = await import('../services/bot-automations.service.js');
    t.after(() => chatRunRegistry.clearAll());
    const activity = t.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
    t.mock.method(providerModelsService, 'getProviderModels', async (provider: string) => ({
      DEFAULT: provider, OPTIONS: [{ value: provider, label: provider, effort: { values: [{ value: 'high' }] } }],
    }));
    const sends: unknown[] = [];
    t.mock.method(providerRuntimeService, 'run', async (...args: Parameters<typeof providerRuntimeService.run>) => {
      const [agent, text, options, writer] = args;
      sends.push([agent, text, options.sessionId, options.model, options.effort]);
      if (text === 'Hello') writer.setSessionId?.('new-thread');
      writer.send({ kind: 'text', role: 'assistant', content: 'Done', responsePhase: 'final_answer' });
      writer.send({ kind: 'complete', exitCode: 0 });
    });
    type Summary = BotResponse & { provider: string; homePath: string; mentionRevision: string };
    const project = projectsDb.createProjectPath(path.join(root, 'linked')).project!;
    const target = await call<Summary>('POST', '', { ...profile, model: 'codex', projectIds: [project.project_id] }, 201);
    const url = '/' + target.id;
    const endpoint = url + '/chat/agent';
    const review = () => call<{ revision: string; enabled: number; requiresSideQuestions: boolean }>('GET', endpoint);
    const chats = () => call<Array<{ sessionId: string; home: boolean }>>('GET', url + '/chats');
    const request = async () => ({
      provider: 'claude', model: 'claude', effort: 'high', revision: (await review()).revision,
      sessionId: target.sessionId, confirmed: true,
    });
    const settings = await call('GET', url);
    const stale = await request();
    sessionsDb.assignProviderSessionId(target.sessionId, 'original-thread');
    const history = path.join(root, 'original.jsonl');
    const transcript = JSON.stringify({ role: 'user', content: 'Original message' });
    await writeFile(history, transcript);
    sessionsDb.createSession('original-thread', 'codex', target.homePath, undefined, undefined, undefined, history);
    const files = () => Promise.all(['SOUL.md', 'MEMORY.md', 'AGENTS.md', 'CLAUDE.md']
      .map(name => readFile(path.join(target.homePath, name), 'utf8')));
    const before = await files();
    const side = await call('POST', url + '/chats', { provider: 'cursor', title: 'Separate', model: 'cursor' }, 201);
    const separate = sessionsDb.getSessionById(side.sessionId);
    const explicit = scheduledMessagesDb.create({
      userId: owner, sessionId: side.sessionId, content: 'Explicit', options: {}, scheduledFor: new Date(Date.now() + 60000),
    });
    await call('GET', endpoint, undefined, 404, owner + 1);
    await call('PUT', endpoint, stale, 404, owner + 1);
    await call('PUT', endpoint, stale, 409);
    const staleModel = await request();
    sessionsDb.setSessionEffort(target.sessionId, 'high');
    await call('PUT', endpoint, staleModel, 409);
    sessionsDb.setSessionEffort(target.sessionId, 'default');
    const earlier = await request();
    await call('PUT', endpoint, { ...earlier, sessionId: side.sessionId }, 409);
    for (const extra of [{ confirmed: false }, { provider: 'unknown' }, { model: 'codex' }, { effort: 'wrong' },
      { model: '' }, { revision: 'bad' }, { providerSessionId: 'original-thread' }, { model: 42 }]) {
      await call('PUT', endpoint, { ...earlier, ...extra }, 400);
    }
    const same = await call('PUT', endpoint, { ...earlier, provider: 'codex', model: 'codex', effort: 'default' });
    assert.equal(same.sessionId, target.sessionId);
    const rules = url + '/automations';
    const add = (prompt: string) => call<{ rules: { id: string; nextAt: number }[] }>('POST', rules,
      { kind: 'interval', prompt, minutes: 5 }, 201);
    const paused = (await add('Paused')).rules[0];
    await call('PUT', rules + '/' + paused.id, { action: 'pause' });
    const due = (await add('Scheduled')).rules[0];
    await call('PUT', endpoint, earlier, 409);
    const runtime = providerRuntimeService;
    await botAutomations.tick(runtime, due.nextAt);
    assert.deepEqual(sends, [['codex', 'Scheduled', target.sessionId, 'codex', 'default']]);
    sends.length = 0;
    const snapshot = await call('GET', rules);
    const original = sessionsDb.getSessionById(target.sessionId);
    const body = await request();
    assert.equal((await review()).enabled, 1);
    // A concurrent settings edit can finish during the asynchronous lookup.
    const memoryPath = path.join(target.homePath, 'MEMORY.md');
    activity.mock.mockImplementationOnce(async () => {
      await writeFile(memoryPath, 'Edited');
      return null;
    });
    await call('PUT', endpoint, body, 409);
    await writeFile(memoryPath, profile.memory);
    activity.mock.mockImplementationOnce(async () => ({
      sessionId: target.sessionId, provider: 'codex', startedAt: 1, lastSeq: 0, queued: true,
    } as const));
    await call('PUT', endpoint, body, 409);
    const pending = t.mock.method(runtime, 'getPendingApprovalsForSession', () => [{}]);
    await call('PUT', endpoint, body, 409);
    pending.mock.restore();
    const run = chatRunRegistry.startRun({ appSessionId: target.sessionId, provider: 'codex',
      providerSessionId: 'original-thread', connection: null, userId: owner });
    assert.ok(run);
    await call('PUT', endpoint, body, 409);
    assert.equal(chatRunRegistry.getRun(target.sessionId), run);
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });
    const db = getConnection();
    db.prepare("INSERT INTO bot_automation_runs (rule_id, run_id, started_at, session_id) VALUES (?, 'claim', 1, ?)")
      .run(due.id, target.sessionId);
    await call('PUT', endpoint, body, 409);
    assert.ok(db.prepare("SELECT 1 FROM bot_automation_runs WHERE run_id = 'claim'").get());
    db.exec("DELETE FROM bot_automation_runs WHERE run_id = 'claim'");

    // Fail the last write, after defaults and the new session have been inserted.
    db.exec("CREATE TEMP TRIGGER fail_switch BEFORE UPDATE OF provider ON bots BEGIN SELECT RAISE(ABORT, 'test'); END");
    await call('PUT', endpoint, body, 500);
    db.exec('DROP TRIGGER fail_switch');
    assert.deepEqual(await call('GET', url), settings);
    assert.equal((await chats()).length, 2);
    const responses = await Promise.all([1, 2].map(() => localFetch(base + endpoint, {
      method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-user': String(owner) },
    })));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const { data: next } = await responses.find(r => r.ok)!.json() as { data: Summary };
    assert.equal(next.id, target.id);
    assert.equal(next.homePath, target.homePath);
    assert.notEqual(next.sessionId, target.sessionId);
    assert.notEqual(next.mentionRevision, target.mentionRevision);
    await call('POST', url + '/mentions', {
      requestId: 'e'.repeat(32), revision: target.mentionRevision, content: 'Old mention',
    }, 409);
    await call('PUT', endpoint, body, 409);
    await call('PUT', url, settings, 409);
    assert.deepEqual(sends, []);
    closeConnection();
    await initializeDatabase();
    assert.deepEqual(await call('POST', url + '/chat'), next);
    assert.deepEqual(await call('GET', rules), snapshot);
    assert.deepEqual(scheduledMessagesDb.listForSession(owner, side.sessionId), [explicit]);
    assert.deepEqual(await files(), before);
    assert.deepEqual((await call('GET', url)).projectIds, [project.project_id]);
    const all = await chats();
    assert.equal(all.length, 3);
    assert.deepEqual(all.filter(c => c.home).map(c => c.sessionId), [next.sessionId]);
    assert.ok(all.some(c => c.sessionId === target.sessionId));
    assert.deepEqual(sessionsDb.getSessionById(target.sessionId), original);
    assert.deepEqual(sessionsDb.getSessionById(side.sessionId), separate);
    assert.equal(sessionsService.resolveProviderSessionId(target.sessionId), 'original-thread');
    assert.equal(sessionsService.resolveProviderSessionId(next.sessionId), null);
    const later = await call('POST', url + '/chats', { title: 'Later', provider: next.provider }, 201);
    for (const session of [next, later]) {
      const row = sessionsDb.getSessionById(session.sessionId)!;
      assert.deepEqual([row.provider, row.model, row.effort, row.jsonl_path], ['claude', 'claude', 'high', null]);
    }
    await runDetachedChatTurn({ userId: owner, sessionId: next.sessionId, content: 'Hello', options: {
      model: 'claude', effort: 'high',
    } }, { runtime });
    assert.equal(sessionsService.resolveProviderSessionId(next.sessionId), 'new-thread');
    assert.equal(sessionsService.resolveProviderSessionId(target.sessionId), 'original-thread');
    assert.equal(await readFile(sessionsDb.getSessionById(target.sessionId)!.jsonl_path!, 'utf8'), transcript);
    await botAutomations.tick(runtime, due.nextAt + 300000);
    await botAutomations.tick(runtime, due.nextAt + 300000);
    assert.deepEqual(sends, [
      ['claude', 'Hello', next.sessionId, 'claude', 'high'],
      ['claude', 'Scheduled', next.sessionId, 'claude', 'high'],
    ]);
    await call('POST', rules, { kind: 'memory', prompt: '', days: [1], time: '03:00', zone: 'Asia/Seoul' }, 201);
    assert.equal((await review()).requiresSideQuestions, true);
    await call('PUT', endpoint, { ...await request(), sessionId: next.sessionId, provider: 'cursor', model: 'cursor' }, 409);
    await call('DELETE', url);
  });

  const bot = await call('POST', '', { ...profile, model, effort: 'high' }, 201);
  assert.equal(sessionsDb.getSessionById(bot.sessionId)?.model, model);
  assert.equal(sessionsDb.getSessionById(bot.sessionId)?.effort, 'high');
  const url = '/' + bot.id;
  const home = path.join(root, '.cloudcli-bots', bot.id);
  assert.equal(sessionsDb.getSessionById(bot.sessionId)?.project_path, home);
  assert.match(await readFile(path.join(home, 'AGENTS.md'), 'utf8'), /MEMORY.md/);
  assert.match(await readFile(path.join(home, 'CLAUDE.md'), 'utf8'), /@SOUL.md/);
  const initial = await call('GET', url);
  assert.equal(initial.role, profile.role);
  assert.equal(initial.memory, profile.memory);
  assert.deepEqual(await call('GET', '', undefined, 200, owner + 1), []);
  await call('GET', url, undefined, 404, owner + 1);
  await call('POST', url + '/chat', { fresh: true }, 404, owner + 1);
  await call('DELETE', url, undefined, 404, owner + 1);
  await call('PUT', url, { ...initial, name: 'QA', memory: 'Run tests' });
  await call('PUT', url, initial, 409);
  closeConnection();
  await initializeDatabase();
  assert.equal((await call<BotResponse[]>('GET'))[0].name, 'QA');
  assert.equal((await call('GET', url)).memory, 'Run tests');
  assert.equal((await call('POST', url + '/chat')).sessionId, bot.sessionId);
  const next = await call('POST', url + '/chat', { fresh: true });
  assert.notEqual(next.sessionId, bot.sessionId);
  assert.equal(sessionsDb.getSessionById(next.sessionId)?.provider, 'codex');
  assert.equal(sessionsDb.getSessionById(next.sessionId)?.project_path, home);
  sessionsDb.deleteSessionById(next.sessionId);
  const restored = await call('POST', url + '/chat');
  assert.ok(restored.sessionId && restored.sessionId !== next.sessionId);
  assert.equal(sessionsDb.getSessionById(restored.sessionId)?.effort, 'high');
  const topic = { title: 'Roadmap', provider: 'codex' };
  const inherited = await call('POST', url + '/chats', topic, 201);
  assert.equal(sessionsDb.getSessionById(inherited.sessionId)?.effort, 'high');
  const override = await call('POST', url + '/chats', { ...topic, model, effort: 'low' }, 201);
  assert.equal(sessionsDb.getSessionById(override.sessionId)?.effort, 'low');
  const defaults = await call('GET', url);
  await call('PUT', url, { ...defaults, model, effort: 'low' });
  await call('PUT', url, defaults, 409);
  assert.equal(sessionsDb.getSessionById(restored.sessionId)?.effort, 'high');
  assert.equal(sessionsDb.getSessionById(inherited.sessionId)?.effort, 'high');
  const later = await call('POST', url + '/chats', topic, 201);
  assert.equal(sessionsDb.getSessionById(later.sessionId)?.effort, 'low');
  const side = { title: 'Release notes', provider: 'claude' };
  await call('GET', url + '/chats', undefined, 404, owner + 1);
  await call('POST', url + '/chats', side, 404, owner + 1);
  await call('POST', url + '/chats', { ...side, provider: 'invalid' }, 400);
  await call('POST', url + '/chats', { ...side, title: ' ' }, 400);
  const separate = await call('POST', url + '/chats', side, 201);
  assert.equal(sessionsDb.getSessionById(separate.sessionId)?.model, null);
  assert.notEqual(separate.sessionId, restored.sessionId);
  assert.equal(sessionsDb.getSessionById(separate.sessionId)?.project_path, home);
  assert.equal((await call('POST', url + '/chat')).sessionId, restored.sessionId);
  const chats = await call<Array<{ sessionId: string; home: boolean; title: string }>>('GET', url + '/chats');
  assert.deepEqual(chats.filter((chat) => chat.home).map((chat) => chat.sessionId), [restored.sessionId]);
  assert.equal(chats.find((chat) => chat.sessionId === separate.sessionId)?.title, side.title);

  const first = projectsDb.createProjectPath(path.join(root, 'repo-one')).project;
  const second = projectsDb.createProjectPath(path.join(root, 'repo-two')).project;
  assert.ok(first && second);
  const projectIds = [second.project_id, first.project_id];
  const instructions = path.join(home, 'AGENTS.md');
  const oldInstructions = await readFile(instructions, 'utf8');
  await writeFile(instructions, oldInstructions + 'Local notes');
  const before = await call('GET', url);
  await call('PUT', url, { ...before, projectIds: ['invented'] }, 400);
  await call('PUT', url, { ...before, projectIds: 'bad' }, 400);
  await call('PUT', url, { ...before, projectIds });
  const linked = await call('GET', url);
  assert.deepEqual(linked.projectIds, projectIds);
  assert.match(await readFile(instructions, 'utf8'), /Local notes[\s\S]*repo-two.*repo-one/);
  await call('PUT', url, before, 409);
  await t.test('owner-scoped automation dispatch, change detection and proactive replies', async suite => {
    const { botAutomations } = await import('@/modules/bots/services/bot-automations.service.js');
    const { startBotAutomations, stopBotAutomations } = await import('@/modules/bots/index.js');
    const endpoint = url + '/automations';
    type Result = {
      rules: Array<{ id: string; state: string; enabled: number; nextAt: number; workerSession: string | null }>;
      notices: Array<{ id: string; message: string; kind: string; workerTitle: string | null; workerSession: string | null; dismissed: number }>;
      suggestions: Array<{ id: string; title: string; ask: string; link: string | null }>;
    };
    const list = () => call<Result>('GET', endpoint);
    const add = (body: object) => call<Result>('POST', endpoint, { minutes: 5, prompt: 'Review', ...body }, 201);
    const control = (id: string, action: string) => call<Result>('PUT', endpoint + '/' + id, { action });
    let busy = true;
    let asks = 0;
    let answer = 'NO_UPDATE';
    const runtime = {
      hasBackgroundWork: () => busy,
      getPendingApprovalsForSession: () => [],
      askSideQuestion: async () => {
        asks++;
        return { status: 'done', answer };
      },
    } as unknown as ProviderRuntimeGateway;
    const sends: string[] = [];
    function reply(content = 'Done') {
      return [
        createNormalizedMessage({ kind: 'text', role: 'assistant', content, provider: 'codex' }),
        createCompleteMessage({ exitCode: 0, provider: 'codex' }),
      ];
    }
    const tick = (now: number) => botAutomations.tick(runtime, now, async (input, { tracking }) => {
      assert.equal(input.sessionId, restored.sessionId);
      assert.equal(input.userId, owner);
      assert.equal(input.options?.effort, 'high');
      assert.ok(!input.interruptActiveRun);
      sends.push(input.content);
      tracking!.complete(reply());
      return { started: true, error: null };
    });
    // Creation, editing, reopening Home and reading automations must never opt a bot in.
    const empty = await list();
    assert.deepEqual(empty.rules, []);
    assert.ok(!('connections' in empty));
    assert.equal(getConnection().prepare('SELECT 1 FROM bot_look_options').get(), undefined);
    assert.equal(external.mock.callCount(), 0);
    await call('GET', endpoint, undefined, 404, owner + 1);
    await call('POST', endpoint, { kind: 'interval', prompt: 'Wait', minutes: 1 }, 400);
    await call('POST', endpoint, { kind: 'once', prompt: 'Wait', at: 1 }, 400);
    const homeDraft = { draftId: 'a'.repeat(32), homeSession: restored.sessionId, kind: 'interval', minutes: 30, prompt: 'Check' };
    await call('POST', endpoint, { ...homeDraft, homeSession: 'stale' }, 400);
    await call('POST', endpoint, { ...homeDraft, kind: 'worker' }, 400);
    assert.deepEqual((await list()).rules, []);
    const saved = await add(homeDraft);
    assert.equal(saved.rules.length, 1);
    assert.deepEqual((await add(homeDraft)).rules, saved.rules);
    await call('POST', endpoint, { ...homeDraft, minutes: 45 }, 400);
    assert.deepEqual((await list()).rules, saved.rules);
    assert.deepEqual(sends, []);
    await control(saved.rules[0].id, 'remove');
    const at = Date.now() + 10000;
    const once = (await add({ kind: 'once', at })).rules[0];
    await call('PUT', endpoint + '/' + once.id, { action: 'run' }, 404, owner + 1);
    await tick(at - 1);
    assert.equal((await list()).rules[0].state, 'waiting');
    await tick(at);
    assert.equal((await list()).rules[0].state, 'busy');
    busy = false;
    await Promise.all([tick(at + 60000), tick(at + 60000)]);
    assert.deepEqual(sends, ['Review']);
    assert.equal((await list()).rules[0].enabled, 0);
    await call('PUT', endpoint + '/' + once.id, { action: 'run' }, 400);
    const notice = (await list()).notices[0];
    const dismiss = url + '/notices/' + notice.id + '/dismiss';
    await call('POST', dismiss, {}, 404, owner + 1);
    assert.deepEqual(await call('GET', '/activity', undefined, 200, owner + 1), []);
    assert.equal((await call<unknown[]>('GET', '/activity')).length, 1);
    await call('POST', dismiss, {});
    assert.deepEqual(await call('GET', '/activity'), []);
    const recurring = (await add({ kind: 'interval' })).rules[0];
    await control(recurring.id, 'pause');
    await tick(recurring.nextAt);
    assert.equal(sends.length, 1);
    await control(recurring.id, 'resume');
    await control(recurring.id, 'run');
    await tick(at);
    assert.equal(sends.length, 2);
    getConnection().prepare("UPDATE bot_automations SET state = 'running' WHERE id = ?").run(recurring.id);
    startBotAutomations(runtime);
    stopBotAutomations();
    assert.equal((await list()).rules[0].state, 'error');
    await control(recurring.id, 'remove');

    await mkdir(first.project_path, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      '-c', 'commit.gpgsign=false', ...args], { cwd: first.project_path, stdio: 'ignore' });
    git('init');
    git('commit', '--allow-empty', '-m', 'baseline');
    const commit = (await add({ kind: 'commit' })).rules[0];
    await tick(at);
    assert.equal(sends.length, 2);
    git('commit', '--allow-empty', '-m', 'new revision');
    await tick(at + 300000);
    await tick(at + 600000);
    assert.equal(sends.length, 3);
    assert.match(sends[2], /Git observations/);
    assert.doesNotMatch(sends[2], /new revision/);
    await control(commit.id, 'remove');

    const passive = (await add({ kind: 'look', prompt: '' })).rules[0];
    await tick(at);
    assert.ok((await list()).notices.some((item) => item.message.includes('tracked files')));
    assert.equal(asks, 0);
    await control(passive.id, 'remove');
    const look = (await add({ kind: 'look', proactive: true })).rules[0];
    await call('POST', endpoint, { kind: 'look', prompt: '', minutes: 10 }, 400);
    await tick(at);
    assert.equal((await list()).rules[0].state, 'needsChat');
    sessionsDb.assignProviderSessionId(restored.sessionId, 'provider-home');
    await tick(at + 300000);
    assert.equal((await list()).rules[0].state, 'quiet');
    await tick(at + 600000);
    assert.equal(asks, 1);
    answer = JSON.stringify([{ title: 'Review changes', why: 'New revision', ask: 'Review this change.' }]);
    await writeFile(path.join(home, 'TASKS.md'), 'private task contents');
    await tick(at + 900000);
    await tick(at + 1200000);
    assert.equal(asks, 2);
    assert.equal(sends.length, 3);
    const checked = await list();
    assert.equal(checked.suggestions.length, 1);
    assert.equal(checked.suggestions[0].ask, 'Review this change.');
    const decide = url + '/suggestions/' + checked.suggestions[0].id;
    await call('POST', decide, { action: 'start' }, 404, owner + 1);
    await call('POST', decide, { action: 'dismiss' });
    await call('POST', decide, { action: 'start' }, 404);
    assert.equal((await list()).suggestions.length, 0);
    assert.doesNotMatch(JSON.stringify(checked), /private task contents/);
    const storedOptions = (id: string) => getConnection().prepare('SELECT options FROM bot_look_options WHERE rule_id = ?')
      .pluck().get(id);
    assert.deepEqual(JSON.parse(String(storedOptions(look.id))), { sessions: false });
    assert.equal(external.mock.callCount(), 0);
    await control(look.id, 'remove');
    const { nextCalendarRun } = await import('@/modules/bots/services/bot-calendar.service.js');
    const schedule = { time: '09:00', days: [1, 2, 3, 4, 5], zone: 'Asia/Seoul' };
    const friday = Date.parse('2026-12-18T09:00:00+09:00');
    assert.equal(nextCalendarRun(JSON.stringify(schedule), friday), Date.parse('2026-12-21T09:00:00+09:00'));
    await call('POST', endpoint, { ...schedule, kind: 'calendar', days: [], prompt: 'Wait' }, 400);
    const { botLook } = await import('@/modules/bots/services/bot-look.service.js');
    const lookSchedule = { ...schedule, hours: botLook.hours('4h') };
    assert.equal(nextCalendarRun(JSON.stringify(lookSchedule), friday), Date.parse('2026-12-18T12:00:00+09:00'));
    const config = { kind: 'look', prompt: 'Review', cadence: '4h', zone: 'Asia/Seoul', proactive: true, sessions: true };
    await call('POST', endpoint, { ...config, github: 'https://example.org/invalid' }, 400);
    await call('POST', endpoint, { ...config, cadence: 'unexpected' }, 400);
    assert.equal(botLook.settings(owner, { github: 'example/project#123' }).github, 'example/project#123');
    sessionsDb.createAppSession('idle-project', 'codex', first.project_path, 'Code review');
    getConnection().prepare("UPDATE sessions SET updated_at=datetime('now', '-2 days') WHERE session_id='idle-project'").run();
    const presets = { '4h': [8, 12, 16, 20], '2h': [8, 10, 12, 14, 16, 18, 20], twice: [8, 13], morning: [8], interval: null };
    for (const [cadence, hours] of Object.entries(presets)) {
      const weekdaysOnly = cadence !== 'twice';
      const local = (await add({ ...config, cadence, weekdaysOnly, minutes: 35 })).rules[0];
      assert.deepEqual(JSON.parse(String(storedOptions(local.id))), { sessions: true });
      assert.ok(!('connections' in await list()));
      const reading = await botLook.gather(owner, bot.id, local.id, projectIds, Date.now());
      assert.deepEqual(reading.errors, []);
      assert.deepEqual(reading.sources.map(source => source.link), ['/session/idle-project']);
      const saved = () => getConnection().prepare('SELECT schedule, minutes FROM bot_automations WHERE id = ?').get(local.id);
      const expected = { schedule: hours ? JSON.stringify({
        time: '08:00', zone: config.zone, days: weekdaysOnly ? schedule.days : [0, 1, 2, 3, 4, 5, 6], hours,
      }) : null, minutes: hours ? 0 : 35 };
      assert.deepEqual(saved(), expected);
      await control(local.id, 'pause');
      await control(local.id, 'resume');
      assert.deepEqual(saved(), expected);
      await control(local.id, 'remove');
    }
    assert.equal(external.mock.callCount(), 0);
    const scheduled = (await add({ ...config, github: 'example/project' })).rules[0];
    assert.ok(scheduled.nextAt > Date.now());
    const original = storedOptions(scheduled.id);
    const legacyOptions = JSON.stringify({ sessions: true, github: 'example/project', slack: true, linear: true });
    const setOptions = (value: unknown) => getConnection().prepare('UPDATE bot_look_options SET options = ? WHERE rule_id = ?')
      .run(value, scheduled.id);
    // Old local rows included disabled external keys. Reading them must stay offline.
    const disabled = JSON.stringify({ sessions: true, github: '', slack: false, linear: false });
    setOptions(disabled);
    const localOnly = await botLook.gather(owner, bot.id, scheduled.id, projectIds, Date.now());
    assert.deepEqual(localOnly.errors, []);
    assert.equal(localOnly.sources[0].link, '/session/idle-project');
    assert.equal(storedOptions(scheduled.id), disabled);
    setOptions(legacyOptions);
    closeConnection();
    await initializeDatabase();
    await list();
    await control(scheduled.id, 'pause');
    await control(scheduled.id, 'resume');
    assert.equal(storedOptions(scheduled.id), legacyOptions);
    assert.equal(external.mock.callCount(), 0);
    setOptions(original);
    let invalidChecks = false;
    const fetchRemote = t.mock.method(globalThis, 'fetch', async (address: string) => {
      assert.ok(address.startsWith('https://api.github.com/repos/example/project/'));
      if (invalidChecks && address.includes('actions')) return Response.json(null);
      return Response.json(address.includes('actions') ? { workflow_runs: [] } : [{ number: 123, title: 'New issue', comments: 2 }]);
    });
    try {
      const { sources } = await botLook.gather(owner, bot.id, scheduled.id, projectIds, Date.now());
      assert.equal(sources[0].link, '/session/idle-project');
      assert.match(sources[0].label, /idle over a day/);
      assert.equal(sources[1].link, 'https://github.com/example/project/issues/123');
      invalidChecks = true;
      const partial = await botLook.gather(owner, bot.id, scheduled.id, projectIds, Date.now());
      assert.deepEqual(partial.errors, ['GitHub CI']);
      assert.deepEqual(partial.sources, sources);
      const cards = botLook.parse(JSON.stringify([
        { title: 'Review changes', why: 'Repeat', ask: 'Already dismissed' },
        { title: 'Follow up', why: 'Waiting', ask: 'Check status', source: 0, link: 'https://example.org' },
        { title: 'Follow up', why: 'Duplicate', ask: 'Check status' },
      ]), sources);
      assert.equal(botLook.publish(bot.id, cards, Date.now()), 1);
      assert.equal(botLook.pending(bot.id)[0].link, '/session/idle-project');
      assert.equal(botLook.parse('[]', []).length, 0);
      assert.equal(botLook.parse(JSON.stringify(new Array(10).fill(cards[0])), []).length, 5);
    } finally {
      fetchRemote.mock.restore();
    }
    const item = (await list()).suggestions[0];
    await call('POST', url + '/suggestions/' + item.id, { action: 'start' });
    assert.equal(sends.length, 3);
    assert.deepEqual(botLook.history(bot.id, Date.now()).started, ['Follow up']);
    assert.deepEqual(botLook.history(bot.id, Date.now() + 15 * 86400000).started, []);
    assert.deepEqual(botLook.history(bot.id, Date.now() + 15 * 86400000).dismissed, ['Review changes']);
    assert.deepEqual(botLook.history(bot.id, Date.now() + 31 * 86400000).dismissed, []);
    await control(scheduled.id, 'remove');
    const daily = (await add({ kind: 'calendar', ...schedule })).rules[0];
    await tick(daily.nextAt);
    assert.equal(sends.length, 4);
    assert.ok((await list()).rules[0].nextAt > daily.nextAt);
    await control(daily.id, 'remove');

    answer = 'Use a separate test branch.';
    const memory = (await add({ kind: 'memory', ...schedule, prompt: '' })).rules[0];
    await tick(memory.nextAt);
    const proposal = (await list()).notices.find((entry) => entry.message === answer);
    assert.ok(proposal);
    const review = url + '/notices/' + proposal.id + '/memory';
    assert.equal((await call('GET', url)).memory, 'Run tests');
    await call('POST', review, { action: 'apply' }, 404, owner + 1);
    await call('POST', review, { action: 'apply' });
    assert.equal((await call('GET', url)).memory, 'Run tests\n\n' + answer);
    await call('POST', review, { action: 'apply' }, 400);
    await call('POST', review, { action: 'undo' });
    assert.equal((await call('GET', url)).memory, 'Run tests');
    await tick((await list()).rules[0].nextAt);
    assert.equal(asks, 3);
    await control(memory.id, 'remove');
    assert.equal(external.mock.callCount(), 0);

    // Simulate a pre-link database, then reopen with the migration applied twice.
    const legacy = (await list()).notices.map(item => ({ ...item, homeSession: null }));
    getConnection().exec('ALTER TABLE bot_notices DROP COLUMN worker_session; ALTER TABLE bot_automations DROP COLUMN completed_session');
    for (let i = 0; i < 2; i++) {
      closeConnection();
      await initializeDatabase();
      assert.deepEqual((await list()).notices, legacy);
    }

    await call('POST', endpoint, { kind: 'worker', projectId: 'unknown', prompt: 'Check' }, 400);
    // A pending Home question must not prevent an independent worker launch.
    const homeJob = (await add({ kind: 'once', at: Date.now() + 10000 })).rules[0];
    await botAutomations.tick(runtime, homeJob.nextAt, async (_, { tracking }) => {
      tracking!.complete(reply('NEEDS_YOU: Which version?'));
      return { started: true, error: null };
    });
    const question = (await list()).notices.find(entry => entry.kind === 'decision' && !entry.dismissed);
    assert.ok(question);
    const delegate = async (prompt: string) => (await add({ kind: 'worker', projectId: first.project_id, prompt })).rules[0];
    const worker = await delegate('Review A');
    let workerId = '';
    await botAutomations.tick(runtime, worker.nextAt, async ({ sessionId, content }, { tracking }) => {
      assert.match(content, /Review/);
      assert.notEqual(sessionId, restored.sessionId);
      workerId = sessionId;
      tracking!.complete(reply());
      return { started: true, error: null };
    });
    assert.equal((await list()).rules[0].state, 'sent');
    await call('POST', url + '/notices/' + question.id + '/dismiss', { resolve: true });
    await control(homeJob.id, 'remove');
    const worktree = sessionsDb.getSessionById(workerId)?.project_path;
    assert.ok(worktree && worktree !== first.project_path && worktree !== home);
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: worktree, encoding: 'utf8' }).trim(), 'bot/' + worker.id);
    await call('PUT', endpoint + '/' + worker.id, { action: 'run' }, 400);
    const pending = { ...runtime, getPendingApprovalsForSession: (id: string) => id === workerId ? [{}] : [] };
    startBotAutomations(pending);
    try {
      const inbox = await call<{ approvals: Array<{ sessionId: string }> }>('GET', endpoint);
      assert.deepEqual(inbox.approvals.map((entry) => entry.sessionId), [workerId]);
      const activity = await call<Array<{ workers: unknown[] }>>('GET', '/activity');
      assert.deepEqual(activity.flatMap(row => row.workers), [
        { sessionId: workerId, title: 'QA · Review A', status: 'approval' },
      ]);
    } finally {
      stopBotAutomations();
    }
    await control(worker.id, 'remove');
    assert.ok(sessionsDb.getSessionById(workerId));
    git('worktree', 'remove', worktree);

    const other = await delegate('Review B');
    await botAutomations.tick(runtime, other.nextAt, async (_, { tracking }) => {
      tracking!.complete(reply());
      return { started: true, error: null };
    });
    const otherId = (await list()).rules[0].workerSession;
    assert.ok(otherId && otherId !== workerId);
    closeConnection();
    await initializeDatabase();
    await call('GET', endpoint, undefined, 404, owner + 1);
    const handoffs = () => call<{ tasks: { id: string; sessionId: string; revision: string }[] }>('GET', url + '/handoffs');
    assert.equal((await handoffs()).tasks.find(task => task.id === other.id)?.sessionId, otherId);
    // A worker created before this migration retains a unique completion notice.
    getConnection().prepare('UPDATE bot_automations SET completed_session = NULL WHERE id = ?').run(other.id);
    assert.equal((await handoffs()).tasks.find(task => task.id === other.id)?.sessionId, otherId);
    const results = async () => (await list()).notices.filter(item => item.kind === 'worker');
    assert.deepEqual((await results()).map(item => [item.message, item.workerTitle, item.workerSession]), [
      ['Done', 'QA · Review B', otherId], ['Done', 'QA · Review A', workerId],
    ]);
    const workers = async () => (await call<Array<{ workers: { sessionId: string; status: string }[] }>>('GET', '/activity')).flatMap(row => row.workers);
    assert.deepEqual(await workers(), [{ sessionId: otherId, title: 'QA · Review B', status: 'sent' }]);
    assert.deepEqual(await call('GET', '/activity', undefined, 200, owner + 1), []);
    sessionsDb.updateSessionIsArchived(otherId, true);
    assert.ok(!(await handoffs()).tasks.some(task => task.id === other.id));
    assert.deepEqual(await workers(), []);
    assert.equal((await list()).rules[0].workerSession, null);
    assert.equal((await results())[0].workerSession, null);
    assert.equal((await results())[0].workerTitle, null);
    sessionsDb.updateSessionIsArchived(otherId, false);
    await suite.test('a legacy worker transfers only its task to a different provider', async t => {
      const { providerRuntimeService, sessionsService } = await import('@/modules/providers/index.js');
      t.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
      const run = t.mock.method(providerRuntimeService, 'run', async (...args: Parameters<typeof providerRuntimeService.run>) => {
        const writer = args[3];
        writer.send({ kind: 'text', role: 'assistant', content: 'Reviewed', responsePhase: 'final_answer' });
        writer.send({ kind: 'complete', exitCode: 0 });
      });
      const recipient = await call<BotResponse & { mentionRevision: string }>('POST', '', { ...profile, provider: 'claude' }, 201);
      const task = (await handoffs()).tasks.find(task => task.id === other.id);
      assert.ok(task);
      const body = { taskId: task.id, revision: task.revision, targetId: recipient.id, targetRevision: recipient.mentionRevision,
        context: '', confirmed: true };
      const accepted = await call<BotResponse>('POST', url + '/handoffs', body, 202);
      await call('POST', url + '/handoffs', body, 409);
      assert.equal(run.mock.callCount(), 1);
      const [provider, text, options] = run.mock.calls[0].arguments;
      assert.equal(provider, 'claude');
      assert.equal(text, 'Task: Review B\nStatus: completed\nSource: /session/' + otherId);
      assert.equal(options.sessionId, accepted.sessionId);
      assert.equal(options.cwd, sessionsDb.getSessionById(recipient.sessionId)?.project_path);
      assert.ok(!(await handoffs()).tasks.some(task => task.id === other.id));
      await call('DELETE', '/' + recipient.id);
    });
    sessionsDb.deleteSessionById(workerId);
    assert.deepEqual((await results()).map(item => [item.message, item.workerSession]), [['Done', otherId], ['Done', null]]);

    const failed = await delegate('Review C');
    await botAutomations.tick(runtime, failed.nextAt, async () => { throw new Error('Lost connection'); });
    const failedId = (await list()).rules[0].workerSession;
    assert.ok(failedId);
    const failures = async () => (await list()).notices.filter(item => item.kind === 'workerFailure');
    assert.equal((await failures())[0].workerSession, failedId);
    const incomplete = await delegate('Review D');
    getConnection().prepare("UPDATE bot_automations SET state = 'running', enabled = 1 WHERE id IN (?, ?)").run(other.id, incomplete.id);
    for (let i = 0; i < 2; i++) {
      startBotAutomations(runtime);
      stopBotAutomations();
      const notices = await failures();
      assert.deepEqual(notices.map(item => item.workerSession), [null, failedId]);
      assert.ok(notices.every(item => !item.message.includes('Review')));
      assert.equal((await results()).filter(item => item.workerSession === otherId).length, 1);
    }
    for (const rule of [other, failed, incomplete]) {
      await call('PUT', endpoint + '/' + rule.id, { action: 'run' }, 400);
    }
    assert.deepEqual((await workers()).sort((a, b) => a.status.localeCompare(b.status)), [
      { sessionId: failedId, title: 'QA · Review C', status: 'error' },
      { sessionId: otherId, title: 'QA · Review B', status: 'sent' },
    ]);
    const acknowledged = (await failures())[0].id;
    await call('POST', url + '/notices/' + acknowledged + '/dismiss', {});
    assert.equal((await failures()).find(item => item.id === acknowledged)?.dismissed, 1);
    const questions = async () => (await list()).notices.filter(item => item.kind === 'decision' && !item.dismissed);
    const workspaces = [];
    let answerText = '';
    for (const task of ['Release', 'Rollback']) {
      const next = await delegate(task);
      answerText = 'NEEDS_YOU: ' + task + '?';
      await botAutomations.tick(runtime, next.nextAt, async ({ content }, { tracking }) => {
        assert.match(content, /NEEDS_YOU:/);
        tracking!.complete(reply(answerText));
        return { started: true, error: null };
      });
      const session = (await list()).rules[0].workerSession;
      assert.ok(session);
      assert.ok((await workers()).some(entry => entry.sessionId === session
        && entry.status === 'decision'));
      workspaces.push(sessionsDb.getSessionById(session)!.project_path!);
      await control(next.id, 'remove');
    }
    const waiting = await questions();
    assert.equal(waiting.length, 2);
    assert.equal(waiting[0].message, 'Rollback?');
    assert.equal(waiting[1].message, 'Release?');
    assert.ok(waiting[0].workerSession && waiting[0].workerSession !== waiting[1].workerSession);
    const decisionCount = async () => (await call<Array<{ decisions: number }>>('GET', '/activity'))[0].decisions;
    assert.equal(await decisionCount(), 2);
    const resolveUrl = url + '/notices/' + waiting[0].id + '/dismiss';
    await call('POST', resolveUrl, { resolve: true }, 404, owner + 1);
    await call('POST', resolveUrl, {});
    assert.equal(await decisionCount(), 2);
    await call('POST', resolveUrl, { resolve: true });
    closeConnection();
    await initializeDatabase();
    assert.equal(await decisionCount(), 1);
    assert.deepEqual(await questions(), [waiting[1]]);
    for (const dir of workspaces) git('worktree', 'remove', dir);
    for (const id of [otherId, failedId]) git('worktree', 'remove', sessionsDb.getSessionById(id)!.project_path!);
  });
  await call('PUT', url, { ...linked, projectIds: [] });
  assert.doesNotMatch(await readFile(instructions, 'utf8'), /repo-one/);
  assert.match(await readFile(instructions, 'utf8'), /Local notes/);
  const file = path.join(home, 'MEMORY.md');
  await rm(file);
  await call('POST', url + '/chat', { fresh: true }, 409);
  await call('POST', url + '/chat', {}, 409);
  await call('POST', url + '/chats', side, 409);
  assert.equal((await call<BotResponse[]>('GET'))[0].sessionId, restored.sessionId);
  assert.equal((await call<BotResponse[]>('GET', url + '/chats')).length, chats.length);
  await writeFile(file, 'Run tests');
  const settings = await call('GET', url);
  await writeFile(file, 'Edited outside CloudCLI');
  await call('PUT', url, settings, 409);
  assert.equal((await call('GET', url)).memory, 'Edited outside CloudCLI');
  if (process.platform !== 'win32') {
    await rm(file);
    await symlink(path.join(home, 'SOUL.md'), file);
    await call('GET', url, undefined, 409);
    await call('PUT', url, settings, 409);
  }
  await call('DELETE', url);
  assert.deepEqual(await call('GET'), []);
  assert.ok(sessionsDb.getSessionById(bot.sessionId));
  assert.equal(await readFile(path.join(home, 'SOUL.md'), 'utf8'), profile.role);
});
