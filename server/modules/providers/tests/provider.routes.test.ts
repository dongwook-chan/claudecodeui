import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, projectsDb, providerModelsDb, sessionsDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { IProvider, FetchHistoryResult, BackgroundTaskSummary, ProviderModelsDefinition, ProviderSessionModel, createApiSuccessResponse, WorkflowAgentActivity } from '@/shared/index.js';
import { AppError, IS_PLATFORM } from '@/shared/index.js';

async function withProviderServer(
  run: (baseUrl: string, workspacePath: string) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-routes-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  const app = express().use(express.json()).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, path.join(tempDirectory, 'workspace'));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('model APIs hide superseded releases and normalize stale saved and explicit selections', async () => {
  const adapter = providerRegistry.resolveProvider('codex').models;
  const originalModels = adapter.getSupportedModels;
  adapter.getSupportedModels = async () => ({
    OPTIONS: [
      { value: 'gpt-6.2-astra', label: 'Astra' },
      { value: 'gpt-6.1-sol', label: 'Old Sol' },
      { value: 'gpt-6.2-sol', label: 'New Sol' },
    ],
    DEFAULT: 'gpt-6.1-sol',
  });
  try {
    await withProviderServer(async (baseUrl, workspacePath) => {
      sessionsDb.createAppSession('old-model', 'codex', workspacePath);
      sessionsDb.setSessionModel('old-model', 'gpt-6.1-sol');
      providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-6-sol', model: 'Legacy custom Sol' });
      const modelsResponse = await fetch(`${baseUrl}/api/providers/codex/models`);
      const { data: { models } } = await modelsResponse.json() as { data: { models: ProviderModelsDefinition } };
      assert.equal(modelsResponse.status, 200);
      assert.deepEqual(models.OPTIONS.map((option: { value: string }) => option.value), ['gpt-6.2-astra', 'gpt-6.2-sol']);
      assert.equal(models.DEFAULT, 'gpt-6.2-sol');
      assert.equal(models.SUPERSEDED_MODELS?.['gpt-6-sol'], 'gpt-6.2-sol');
      assert.equal(providerModelsDb.listCustomProviderModels('codex').length, 1);

      const activeUrl = `${baseUrl}/api/providers/codex/sessions/old-model/active-model`;
      const active = await (await fetch(activeUrl)).json() as { data: ProviderSessionModel };
      assert.equal(active.data.model, 'gpt-6.2-sol');
      for (const sessionId of ['old-model', 'not-created-yet']) {
        const response = await fetch(`${baseUrl}/api/providers/codex/sessions/${sessionId}/active-model`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-5.6-sol' }),
        });
        assert.equal(response.status, 200);
        const selection = await response.json() as { data: ProviderSessionModel };
        assert.equal(selection.data.model, 'gpt-6.2-sol');
      }
      assert.equal(sessionsDb.getSessionById('old-model')?.model, 'gpt-6.2-sol');
    });
  } finally {
    adapter.getSupportedModels = originalModels;
  }
});

test('session creation route names a CloudCLI session from the initial message', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'codex',
        projectPath: workspacePath,
        initialMessage: 'abcd  efg\nhij klm nop',
      }),
    });
    const payload = await response.json() as {
      data: { sessionId: string; sessionName: string };
    };

    assert.equal(response.status, 201);
    assert.equal(payload.data.sessionName, 'abcd efg hij klm');
    assert.equal(
      sessionsDb.getSessionById(payload.data.sessionId)?.custom_name,
      'abcd efg hij klm',
    );
  });
});

test('session creation records the composer selection on the new row', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'codex',
        projectPath: workspacePath,
        initialMessage: 'hello',
        model: 'gpt-5.4',
        effort: 'high',
        // Codex has no plan mode, so this one is not recorded.
        permissionMode: 'plan',
      }),
    });
    const payload = await response.json() as { data: { sessionId: string } };
    const row = sessionsDb.getSessionById(payload.data.sessionId);

    assert.equal(response.status, 201);
    assert.equal(row?.model, 'gpt-5.4');
    assert.equal(row?.effort, 'high');
    assert.equal(row?.permission_mode, null);
  });
});

test('discard-unsent removes only sessions without an accepted first send', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('never-sent', 'codex', workspacePath);
    const discarded = await fetch(`${baseUrl}/api/providers/sessions/never-sent/discard-unsent`, {
      method: 'POST',
    });
    const discardedBody = await discarded.json() as { data: { status: string } };
    assert.equal(discarded.status, 200);
    assert.equal(discardedBody.data.status, 'deleted');
    assert.equal(sessionsDb.getSessionById('never-sent'), null);

    sessionsDb.createAppSession('accepted-send', 'codex', workspacePath);
    sessionsDb.recordAcceptedClientSend('accepted-send', 'request-1');
    const retained = await fetch(`${baseUrl}/api/providers/sessions/accepted-send/discard-unsent`, {
      method: 'POST',
    });
    const retainedBody = await retained.json() as { data: { status: string } };
    assert.equal(retainedBody.data.status, 'accepted');
    assert.ok(sessionsDb.getSessionById('accepted-send'));
  });
});

test('moving a session files the complete fork family and survives provider indexing', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const source = projectsDb.createProjectPath(workspacePath).project!;
    const target = projectsDb.createProjectPath(path.join(workspacePath, 'target')).project!;
    const third = projectsDb.createProjectPath(path.join(workspacePath, 'third')).project!;
    const transcript = path.join(workspacePath, 'root.jsonl');
    const activity = '2025-05-02T11:12:00.000Z';
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', activity, activity, transcript);
    sessionsDb.createSession('unrelated', 'codex', workspacePath);
    const createFork = (id: string, parentId: string) => sessionsDb.createForkedSession({
      sessionId: id,
      provider: 'codex',
      projectPath: workspacePath,
      customName: id,
      providerSessionId: id + '-native',
      jsonlPath: path.join(workspacePath, id + '.jsonl'),
      forkedFromSessionId: parentId,
      model: null,
      effort: null,
    });
    createFork('child', 'root');
    createFork('archived-sibling', 'root');
    createFork('grandchild', 'archived-sibling');
    sessionsDb.updateSessionIsArchived('archived-sibling', true);

    const move = (id: string, from: unknown, to: unknown) => fetch(baseUrl + '/api/providers/sessions/' + id + '/move', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceProjectId: from, targetProjectId: to }),
    });
    assert.equal((await move('child', source.project_id, [target.project_id])).status, 400);
    assert.equal((await move('child', source.project_id, 'missing')).status, 404);
    assert.equal((await move('child', third.project_id, target.project_id)).status, 409);
    assert.equal(sessionsDb.getSessionById('child')?.project_path, workspacePath);

    // The client may only have this child in its page. The server owns the
    // membership decision and traverses the archived branch as well.
    const response = await move('child', source.project_id, target.project_id);
    assert.equal(response.status, 200);
    const { data } = await response.json() as { data: { sessionIds: string[] } };
    assert.deepEqual(data.sessionIds.sort(), ['archived-sibling', 'child', 'grandchild', 'root']);
    assert.equal((await move('child', source.project_id, target.project_id)).status, 200);
    assert.equal((await move('child', source.project_id, third.project_id)).status, 409);
    for (const id of data.sessionIds) {
      const row = sessionsDb.getSessionById(id);
      assert.equal(row?.project_path, target.project_path);
      assert.equal(row?.provider_project_path, workspacePath);
    }
    assert.equal(sessionsDb.getSessionById('archived-sibling')?.isArchived, 1);
    assert.equal(sessionsDb.getSessionById('unrelated')?.project_path, workspacePath);
    assert.equal(sessionsDb.getSessionById('root')?.updated_at, activity);

    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', activity, activity, transcript);
    assert.equal(sessionsDb.getSessionById('root')?.project_path, target.project_path);
    assert.equal(sessionsDb.getSessionById('root')?.jsonl_path, transcript);
    assert.equal(sessionsDb.getSessionById('root')?.provider_session_id, 'root');
    createFork('new-fork', 'root');
    assert.equal(sessionsDb.getSessionById('new-fork')?.project_path, target.project_path);
    assert.equal(sessionsDb.getSessionById('new-fork')?.provider_project_path, workspacePath);
    assert.equal(sessionsDb.getSessionById('new-fork')?.forked_from_session_id, 'root');

    assert.equal((await move('unrelated', source.project_id, third.project_id)).status, 200);
    assert.equal(sessionsDb.getSessionById('unrelated')?.project_path, third.project_path);
    assert.equal((await move('root', target.project_id, third.project_id)).status, 200);
    assert.equal(sessionsDb.getSessionById('root')?.provider_project_path, workspacePath);
  });
});

test('conversation search streams title matches before transcript results', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession(
      'title-only-session',
      'codex',
      workspacePath,
      'Release planning notes',
    );
    const transcriptPath = path.join(path.dirname(workspacePath), 'codex-search.jsonl');
    await writeFile(transcriptPath, `${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-08-12T09:00:00.000Z',
      payload: {
        type: 'user_message',
        kind: 'plain',
        message: 'Release planning also appears in this conversation.',
      },
    })}\n`);
    sessionsDb.createSession(
      'transcript-session',
      'codex',
      workspacePath,
      'Unrelated session',
      undefined,
      undefined,
      transcriptPath,
    );

    const response = await fetch(
      `${baseUrl}/api/providers/search/sessions?q=release%20planning&limit=50`,
    );
    const eventStream = await response.text();
    const titleEventIndex = eventStream.indexOf('event: title-results');
    const conversationEventIndex = eventStream.indexOf('event: result');
    const doneEventIndex = eventStream.indexOf('event: done');

    assert.equal(response.status, 200);
    assert.ok(titleEventIndex >= 0);
    assert.ok(conversationEventIndex > titleEventIndex);
    assert.ok(doneEventIndex > titleEventIndex);

    const titleDataLine = eventStream
      .slice(titleEventIndex, conversationEventIndex)
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(titleDataLine);

    const titlePayload = JSON.parse(titleDataLine.slice('data: '.length)) as {
      titleResults: Array<{
        sessionId: string;
        sessionTitle: string;
        provider: string;
      }>;
    };
    assert.equal(titlePayload.titleResults.length, 1);
    assert.equal(titlePayload.titleResults[0]?.sessionId, 'title-only-session');
    assert.equal(titlePayload.titleResults[0]?.sessionTitle, 'Release planning notes');
    assert.equal(titlePayload.titleResults[0]?.provider, 'codex');
  });
});

test('reasoning effort is persisted and returned with the active session model', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('effort-session', 'codex', workspacePath);

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-effort`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ effort: 'ultra' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { effort: string; sessionId: string };
    };

    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.effort, 'ultra');
    assert.equal(sessionsDb.getSessionById('effort-session')?.effort, 'ultra');

    const readResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-model`,
    );
    const readPayload = await readResponse.json() as {
      data: { effort: string | null; sessionId: string };
    };

    assert.equal(readResponse.status, 200);
    assert.equal(readPayload.data.sessionId, 'effort-session');
    assert.equal(readPayload.data.effort, 'ultra');
  });
});

test('permission mode is persisted per session and seeds the project selection', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('mode-session', 'codex', workspacePath);
    const postMode = (permissionMode: string) => fetch(
      `${baseUrl}/api/providers/codex/sessions/mode-session/active-permission-mode`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ permissionMode }),
      },
    );

    // Codex has no plan mode.
    assert.equal((await postMode('plan')).status, 400);
    assert.equal((await postMode('acceptEdits')).status, 200);
    assert.equal(sessionsDb.getSessionById('mode-session')?.permission_mode, 'acceptEdits');
    // A Claude URL cannot store Claude's plan mode on this Codex session.
    const crossProvider = await fetch(
      `${baseUrl}/api/providers/claude/sessions/mode-session/active-permission-mode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissionMode: 'plan' }) },
    );
    assert.equal(crossProvider.status, 400);
    assert.equal(sessionsDb.getSessionById('mode-session')?.permission_mode, 'acceptEdits');

    const readResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/mode-session/active-model`,
    );
    const readPayload = await readResponse.json() as { data: { permissionMode: string | null } };
    assert.equal(readPayload.data.permissionMode, 'acceptEdits');

    const projectResponse = await fetch(
      `${baseUrl}/api/providers/codex/project-selection?workspacePath=${encodeURIComponent(workspacePath)}`,
    );
    const projectPayload = await projectResponse.json() as { data: { permissionMode: string | null } };
    assert.equal(projectResponse.status, 200);
    assert.equal(projectPayload.data.permissionMode, 'acceptEdits');

    assert.equal((await fetch(`${baseUrl}/api/providers/codex/project-selection`)).status, 400);
  });
});

test('model routes expose immutable defaults and full custom model CRUD', async () => {
  await withProviderServer(async (baseUrl) => {
    const initialResponse = await fetch(`${baseUrl}/api/providers/codex/models`);
    const initialPayload = await initialResponse.json() as {
      data: {
        cache?: unknown;
        models: {
          OPTIONS: Array<{ recordId?: number; value: string; isCustom: boolean }>;
        };
      };
    };
    assert.equal(initialResponse.status, 200);
    assert.equal('cache' in initialPayload.data, false);
    const predefined = initialPayload.data.models.OPTIONS[0];
    assert.equal(predefined.isCustom, false);
    assert.equal(predefined.recordId, undefined);

    const createResponse = await fetch(`${baseUrl}/api/providers/codex/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'Gateway GPT', id: 'gateway/gpt' }),
    });
    const createPayload = await createResponse.json() as {
      data: { model: { recordId: number; value: string; label: string; isCustom: boolean } };
    };
    assert.equal(createResponse.status, 201);
    assert.equal(createPayload.data.model.isCustom, true);
    const customRecordId = createPayload.data.model.recordId;

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Gateway GPT Updated', id: 'gateway/gpt-v2' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { model: { value: string; label: string } };
    };
    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.model.value, 'gateway/gpt-v2');
    assert.equal(updatePayload.data.model.label, 'Gateway GPT Updated');

    const immutableResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/999999`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Changed', id: 'changed' }),
      },
    );
    const immutablePayload = await immutableResponse.json() as { error: { code: string } };
    assert.equal(immutableResponse.status, 404);
    assert.equal(immutablePayload.error.code, 'MODEL_NOT_FOUND');

    const deleteResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      { method: 'DELETE' },
    );
    const deletePayload = await deleteResponse.json() as {
      data: { models: { OPTIONS: Array<{ recordId: number }> } };
    };
    assert.equal(deleteResponse.status, 200);
    assert.equal(
      deletePayload.data.models.OPTIONS.some((option) => option.recordId === customRecordId),
      false,
    );
  });
});

test('the refresh route returns the catalog of a provider with nothing to list again', async () => {
  await withProviderServer(async (baseUrl) => {
    type CatalogPayload = { success: boolean; data: { provider: string; models: { OPTIONS: unknown[]; DEFAULT: string } } };
    const read = await (await fetch(`${baseUrl}/api/providers/cursor/models`)).json() as CatalogPayload;

    const response = await fetch(`${baseUrl}/api/providers/cursor/models/refresh`, { method: 'POST' });
    const refreshed = await response.json() as CatalogPayload;

    assert.equal(response.status, 200);
    assert.equal(refreshed.success, true);
    assert.equal(refreshed.data.provider, 'cursor');
    assert.deepEqual(refreshed.data.models, read.data.models);
    assert.equal('BEDROCK' in refreshed.data.models, false);
  });
});

test('the custom-only route restricts a provider catalog to its custom models', async () => {
  await withProviderServer(async (baseUrl) => {
    type Catalog = {
      OPTIONS: Array<{ value: string; isCustom: boolean }>;
      DEFAULT: string;
      CUSTOM_MODELS_ONLY?: boolean;
    };
    const readCatalog = async (provider: string): Promise<Catalog> => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models`);
      return (await response.json() as { data: { models: Catalog } }).data.models;
    };
    const putCustomOnly = async (provider: string, body: unknown) => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models/custom-only`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        payload: await response.json() as {
          data?: { provider: string; models: Catalog };
          error?: { code: string };
        },
      };
    };

    const builtIn = await readCatalog('codex');
    assert.equal(builtIn.CUSTOM_MODELS_ONLY, false);
    assert.ok(builtIn.OPTIONS.length > 0);

    for (const [model, id] of [['Gateway One', 'gateway/one'], ['Gateway Two', 'gateway/two']]) {
      const created = await fetch(`${baseUrl}/api/providers/codex/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, id }),
      });
      assert.equal(created.status, 201);
    }

    const enabled = await putCustomOnly('codex', { enabled: true });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.payload.data?.provider, 'codex');
    assert.deepEqual(
      enabled.payload.data?.models.OPTIONS.map((option) => option.value),
      ['gateway/one', 'gateway/two'],
    );
    assert.equal(enabled.payload.data?.models.DEFAULT, 'gateway/one');
    assert.equal(enabled.payload.data?.models.CUSTOM_MODELS_ONLY, true);
    // Persisted, and scoped to the one provider.
    assert.deepEqual(await readCatalog('codex'), enabled.payload.data?.models);
    assert.equal((await readCatalog('cursor')).CUSTOM_MODELS_ONLY, false);

    for (const invalid of [{}, { enabled: 'true' }, { enabled: 1 }, []]) {
      const rejected = await putCustomOnly('codex', invalid);
      assert.equal(rejected.status, 400, JSON.stringify(invalid));
      assert.equal(rejected.payload.error?.code, 'INVALID_CUSTOM_MODELS_ONLY');
    }
    assert.equal((await readCatalog('codex')).CUSTOM_MODELS_ONLY, true);

    const disabled = await putCustomOnly('codex', { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.payload.data?.models.DEFAULT, builtIn.DEFAULT);
    assert.equal(
      disabled.payload.data?.models.OPTIONS.length,
      builtIn.OPTIONS.length + 2,
    );
  });
});

test('custom model routes accept, validate, and return reasoning-effort levels', async () => {
  await withProviderServer(async (baseUrl) => {
    const postModel = async (provider: string, body: unknown) => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        payload: await response.json() as {
          data?: {
            model: { recordId: number; effort?: unknown };
            models: { OPTIONS: Array<{ value: string; effort?: unknown }> };
          };
          error?: { code: string; message?: string };
        },
      };
    };

    const created = await postModel('claude', {
      model: 'My Custom Model',
      id: 'my-custom-model',
      effort: { values: [' low ', 'high'], default: 'high' },
    });
    const expectedEffort = { default: 'high', values: [{ value: 'low' }, { value: 'high' }] };
    assert.equal(created.status, 201);
    assert.deepEqual(created.payload.data?.model.effort, expectedEffort);

    const catalogResponse = await fetch(`${baseUrl}/api/providers/claude/models`);
    const catalogPayload = await catalogResponse.json() as {
      data: { models: { OPTIONS: Array<{ value: string; effort?: unknown }>; EFFORT_LEVELS?: string[] } };
    };
    assert.deepEqual(
      catalogPayload.data.models.OPTIONS.find((option) => option.value === 'my-custom-model')?.effort,
      expectedEffort,
    );
    // The model library's toggles come from here, not from the built-in models.
    assert.deepEqual(
      catalogPayload.data.models.EFFORT_LEVELS,
      ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    );

    // OpenCode's allowed levels do not depend on which upstream providers the
    // machine running the tests has connected.
    const openCodeModel = await postModel('opencode', {
      model: 'Router model',
      id: 'openrouter/router-model',
      effort: { values: ['none', 'high'] },
    });
    assert.equal(openCodeModel.status, 201, JSON.stringify(openCodeModel.payload));
    assert.deepEqual(openCodeModel.payload.data?.model.effort, { values: [{ value: 'none' }, { value: 'high' }] });

    // A PATCH from a client that predates effort metadata keeps the levels.
    const renameResponse = await fetch(
      `${baseUrl}/api/providers/claude/models/${created.payload.data?.model.recordId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Renamed', id: 'my-custom-model' }),
      },
    );
    const renamePayload = await renameResponse.json() as { data: { model: { effort?: unknown } } };
    assert.equal(renameResponse.status, 200);
    assert.deepEqual(renamePayload.data.model.effort, expectedEffort);

    const invalidPayloads: Array<{ provider: string; effort: unknown; code: string }> = [
      { provider: 'claude', effort: { values: ['low', 'low'] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['low', ''] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['low'], default: 'high' }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['turbo'] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: 'high', code: 'INVALID_MODEL_EFFORT' },
      { provider: 'cursor', effort: { values: ['low'] }, code: 'MODEL_EFFORT_NOT_SUPPORTED' },
    ];
    for (const [index, invalid] of invalidPayloads.entries()) {
      const rejected = await postModel(invalid.provider, {
        model: `Invalid ${index}`,
        id: `invalid-${index}`,
        effort: invalid.effort,
      });
      assert.equal(rejected.status, 400, JSON.stringify(invalid));
      assert.equal(rejected.payload.error?.code, invalid.code, JSON.stringify(invalid));
    }

    // An oversized list is refused by its length, before any entry is walked:
    // the JSON parser accepts bodies of up to 50 MB.
    const oversized = await postModel('claude', {
      model: 'Oversized',
      id: 'oversized',
      effort: { values: Array.from({ length: 33 }, (_, index) => `level-${index}`) },
    });
    assert.equal(oversized.status, 400);
    assert.equal(oversized.payload.error?.code, 'INVALID_MODEL_EFFORT');
    assert.match(oversized.payload.error?.message ?? '', /at most 32 effort levels/);
  });
});

test('the running-sessions route reports a session held open for background work', async () => {
  // The client polls this route to keep every tab's activity map in step, so
  // a session whose turn ended but whose agent is still running has to be in
  // the payload — flagged as background work, with the tasks to show and stop.
  const tasks: BackgroundTaskSummary[] = [{
    taskId: 'a73dc7a6442f7c415',
    toolUseId: 'toolu_013sUz4iWcNjN6BskVkHUCAr',
    taskType: 'local_agent',
    description: 'Investigate the flaky test',
    startedAt: 1_700_000_000_000,
  }];
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () => [{
    id: 'claude',
    runtime: { listBackgroundWork: () => [{ sessionId: 'held-session', tasks }] },
  } as unknown as IProvider];

  try {
    await withProviderServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/providers/sessions/running`);
      const payload = await response.json() as { data: { sessions: unknown[] } };

      assert.equal(response.status, 200);
      assert.deepEqual(payload.data.sessions, [{
        sessionId: 'held-session',
        provider: 'claude',
        startedAt: 1_700_000_000_000,
        lastSeq: 0,
        background: true,
        canInterrupt: false,
        tasks,
      }]);
    });
  } finally {
    providerRegistry.listProviders = realListProviders;
  }
});

test('the CLI update route refuses while that provider is busy in a session', {
  skip: IS_PLATFORM ? 'platform mode refuses every CLI update before the busy check' : false,
}, async () => {
  // A session held open for background work counts as busy, like a running
  // chat: replacing the CLI under it could break the work it is still doing.
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () => ['claude', 'codex'].map((id) => ({
    id,
    runtime: { listBackgroundWork: () => [{ sessionId: `held-${id}-session`, tasks: [] }] },
  } as unknown as IProvider));

  // The route runs the real service, so the CLI it would update is a stub that
  // only logs its calls: if the busy guard ever broke, this test must not run
  // `claude update` on the developer's own install. PATH holds only the stub's
  // folder, so a broken guard finds neither a `codex` to update nor `npm`.
  const cliDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-routes-cli-'));
  const callLog = path.join(cliDirectory, 'calls.log');
  const stubPath = path.join(cliDirectory, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  await writeFile(callLog, '');
  await writeFile(
    stubPath,
    process.platform === 'win32'
      ? `@echo off\r\necho %* >> "${callLog}"\r\necho 2.1.200 (Claude Code)\r\n`
      : `#!/bin/sh\necho "$*" >> "${callLog}"\necho "2.1.200 (Claude Code)"\n`,
  );
  await chmod(stubPath, 0o755);
  const previousCliPath = process.env.CLAUDE_CLI_PATH;
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const previousPath = process.env[pathKey];
  process.env.CLAUDE_CLI_PATH = stubPath;
  process.env[pathKey] = cliDirectory;

  try {
    await withProviderServer(async (baseUrl) => {
      const busy = await fetch(`${baseUrl}/api/providers/claude/cli/update`, { method: 'POST' });
      const busyPayload = await busy.json() as { error: { code: string } };
      assert.equal(busy.status, 409);
      assert.equal(busyPayload.error.code, 'PROVIDER_CLI_BUSY');
      assert.equal(await readFile(callLog, 'utf8'), '', 'a refused update never runs the CLI');

      // Codex updates separately from CloudCLI too, so the same guard applies.
      const codex = await fetch(`${baseUrl}/api/providers/codex/cli/update`, { method: 'POST' });
      const codexPayload = await codex.json() as { error: { code: string } };
      assert.equal(codex.status, 409);
      assert.equal(codexPayload.error.code, 'PROVIDER_CLI_BUSY');
    });
  } finally {
    providerRegistry.listProviders = realListProviders;
    if (previousPath === undefined) {
      delete process.env[pathKey];
    } else {
      process.env[pathKey] = previousPath;
    }
    if (previousCliPath === undefined) {
      delete process.env.CLAUDE_CLI_PATH;
    } else {
      process.env.CLAUDE_CLI_PATH = previousCliPath;
    }
    await rm(cliDirectory, { recursive: true, force: true });
  }
});

const WORKFLOW_SESSION_ID = 'claude-workflow-routes-session';
const WORKFLOW_RUN_ID = 'wf_16fbf852-274';
const FINISHED_AGENT_ID = 'aa1e064cf8bd159d6';
const UNREPORTED_AGENT_ID = 'ab89f2cde612a51b1';

/**
 * Writes a workflow run's directory the way a real run leaves it under the
 * session's transcript directory: one `agent-<id>.jsonl` per agent, in the
 * row shape an Agent subagent's transcript has, and the journal beside them.
 */
async function writeWorkflowRun(projectDirectory: string): Promise<string> {
  const sessionPath = path.join(projectDirectory, `${WORKFLOW_SESSION_ID}.jsonl`);
  await mkdir(projectDirectory, { recursive: true });
  await writeFile(sessionPath, `${JSON.stringify({ type: 'user', uuid: 'u1', sessionId: WORKFLOW_SESSION_ID, timestamp: '2026-08-21T10:32:10.000Z', message: { role: 'user', content: 'audit the frontend' } })}\n`, 'utf8');

  const runDir = path.join(projectDirectory, WORKFLOW_SESSION_ID, 'subagents', 'workflows', WORKFLOW_RUN_ID);
  await mkdir(runDir, { recursive: true });

  const agentRows = (agentId: string) => [
    { parentUuid: null, isSidechain: true, agentId, type: 'user', uuid: `${agentId}-u1`, timestamp: '2026-08-21T10:32:20.000Z', message: { role: 'user', content: 'You are the analysis step of a code-quality audit.' } },
    { parentUuid: `${agentId}-u1`, isSidechain: true, agentId, type: 'assistant', uuid: `${agentId}-a1`, timestamp: '2026-08-21T10:32:25.000Z', message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'tool_use', id: `toolu_${agentId}_1`, name: 'Grep', input: { pattern: 'useSidebar' } }] } },
    { parentUuid: `${agentId}-a1`, isSidechain: true, agentId, type: 'user', uuid: `${agentId}-u2`, timestamp: '2026-08-21T10:32:26.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${agentId}_1`, content: 'src/modules/sidebar/useSidebar.ts' }] } },
    { parentUuid: `${agentId}-u2`, isSidechain: true, agentId, type: 'assistant', uuid: `${agentId}-a2`, timestamp: '2026-08-21T10:32:40.000Z', message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'text', text: 'One hook owns the sidebar.' }] } },
  ];
  for (const agentId of [FINISHED_AGENT_ID, UNREPORTED_AGENT_ID]) {
    await writeFile(path.join(runDir, `agent-${agentId}.jsonl`), `${agentRows(agentId).map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    await writeFile(path.join(runDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', spawnDepth: 1 }), 'utf8');
  }
  const journal = [
    { type: 'started', key: 'v2:one', agentId: FINISHED_AGENT_ID, label: 'audit:sidebar', phase: 'Audit' },
    { type: 'started', key: 'v2:two', agentId: UNREPORTED_AGENT_ID, label: 'synthesize', phase: 'Synthesize' },
    { type: 'result', key: 'v2:one', agentId: FINISHED_AGENT_ID, result: { area: 'sidebar' } },
  ];
  await writeFile(path.join(runDir, 'journal.jsonl'), `${journal.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

  return sessionPath;
}

test('the workflow agent route reads an agent\'s timeline and status from its run directory', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const sessionPath = await writeWorkflowRun(workspacePath);
    const now = new Date().toISOString();
    sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', workspacePath, 'Workflow session', now, now, sessionPath);

    const agentUrl = (runId: string, agentId: string) =>
      `${baseUrl}/api/providers/sessions/${WORKFLOW_SESSION_ID}/workflows/${runId}/agents/${agentId}`;

    // The SDK streams none of an agent's rows to the parent, so its transcript
    // is the only record of what it did — read on demand, capped like an
    // Agent card's, and settled by the journal beside it.
    const finishedResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, FINISHED_AGENT_ID));
    const finished = (await finishedResponse.json() as { data: WorkflowAgentActivity }).data;
    assert.equal(finishedResponse.status, 200);
    assert.deepEqual(finished.agent, { id: FINISHED_AGENT_ID, label: 'audit:sidebar', model: 'claude-opus-4-1', status: 'completed' });
    assert.equal(finished.activityCount, 2);
    assert.deepEqual(finished.activity.map((entry) => entry.kind), ['tool', 'text']);
    assert.equal(finished.activity[0]?.toolName, 'Grep');
    assert.deepEqual(finished.activity[0]?.toolInput, { pattern: 'useSidebar' });
    assert.deepEqual(finished.activity[0]?.toolResult, { content: 'src/modules/sidebar/useSidebar.ts', isError: false });
    assert.equal(finished.activity[1]?.content, 'One hook owns the sidebar.');

    // A `started` with no `result` or `failed`, and no live run of the session
    // to still be working in: nothing can report for it any more.
    const unreportedResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, UNREPORTED_AGENT_ID));
    const unreported = (await unreportedResponse.json() as { data: WorkflowAgentActivity }).data;
    assert.equal(unreportedResponse.status, 200);
    assert.equal(unreported.agent.status, 'stopped');
    assert.equal(unreported.agent.label, 'synthesize');

    // Both ids name a file under the session directory, so neither may carry
    // anything but the harness's own shapes — not even a well-formed
    // directory that happens to exist.
    for (const [runId, agentId, code] of [
      [`${WORKFLOW_RUN_ID}%2F..`, FINISHED_AGENT_ID, 'INVALID_WORKFLOW_RUN_ID'],
      ['subagents', FINISHED_AGENT_ID, 'INVALID_WORKFLOW_RUN_ID'],
      [WORKFLOW_RUN_ID, '..%2Fjournal', 'INVALID_WORKFLOW_AGENT_ID'],
      [WORKFLOW_RUN_ID, 'aa1e064cf8bd159d', 'INVALID_WORKFLOW_AGENT_ID'],
    ] as const) {
      const response = await fetch(agentUrl(runId, agentId));
      const payload = await response.json() as { error: { code: string } };
      assert.equal(response.status, 400, `${runId}/${agentId}`);
      assert.equal(payload.error.code, code);
    }

    const missingResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, 'a0000000000000000'));
    const missing = await missingResponse.json() as { error: { code: string } };
    assert.equal(missingResponse.status, 404);
    assert.equal(missing.error.code, 'WORKFLOW_AGENT_NOT_FOUND');
  });
});

type SessionRemovalPreviewResponse = ReturnType<typeof createApiSuccessResponse<
  Awaited<ReturnType<typeof sessionsService.getSessionRemovalPreview>>
>>;
type SessionRemovalResponse = ReturnType<typeof createApiSuccessResponse<
  Awaited<ReturnType<typeof sessionsService.deleteOrArchiveSessionById>>
>>;
type SessionRemovalErrorResponse = { error: { code: string } };

test('session removal previews and archives an entire fork branch beyond the loaded sidebar', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    sessionsDb.createSession('root', 'claude', workspacePath, 'Root');
    for (const [id, parent] of [['child', 'root'], ['grandchild', 'child'], ['sibling', 'root']]) {
      sessionsDb.createForkedSession({
        sessionId: id, forkedFromSessionId: parent, provider: 'claude', projectPath: workspacePath,
        providerSessionId: `${id}-native`, jsonlPath: path.join(workspacePath, `${id}.jsonl`),
        customName: id, model: null, effort: null,
      });
    }
    sessionsDb.createSession('other', 'claude', workspacePath, 'Other');
    sessionsDb.updateSessionIsArchived('child', true);

    const previewResponse = await fetch(`${endpoint}/removal`);
    assert.equal(previewResponse.status, 200);
    const { data: preview } = await previewResponse.json() as SessionRemovalPreviewResponse;
    assert.equal(preview.sessionCount, 3);
    assert.equal(preview.archivedDescendantCount, 0);
    assert.equal((await fetch(`${endpoint}?includeDescendants=true`, { method: 'DELETE' })).status, 400);

    const singleResponse = await fetch(endpoint, { method: 'DELETE' });
    assert.equal(singleResponse.status, 200);
    const { data: single } = await singleResponse.json() as SessionRemovalResponse;
    assert.deepEqual(single.sessionIds, ['root']);
    assert.equal(sessionsDb.getSessionById('grandchild')?.isArchived, 0);
    sessionsDb.updateSessionIsArchived('root', false);

    sessionsDb.updateSessionIsArchived('child', false);
    const stale = await fetch(`${endpoint}?includeDescendants=true&expectedScope=${preview.scope}`, { method: 'DELETE' });
    assert.equal(stale.status, 409);
    const { error: staleError } = await stale.json() as SessionRemovalErrorResponse;
    assert.equal(staleError.code, 'SESSION_REMOVAL_SCOPE_CHANGED');
    assert.equal(sessionsDb.getSessionById('root')?.isArchived, 0);
    assert.equal(sessionsDb.getSessionById('sibling')?.isArchived, 0);

    const currentResponse = await fetch(`${endpoint}/removal`);
    assert.equal(currentResponse.status, 200);
    const { data: current } = await currentResponse.json() as SessionRemovalPreviewResponse;
    const archive = await fetch(`${endpoint}?includeDescendants=true&expectedScope=${current.scope}`, { method: 'DELETE' });
    assert.equal(archive.status, 200);
    const { data: archived } = await archive.json() as SessionRemovalResponse;
    assert.deepEqual(new Set(archived.sessionIds), new Set(['root', 'child', 'grandchild', 'sibling']));
    assert.equal(sessionsDb.getSessionById('other')?.isArchived, 0);
    assert.deepEqual(
      new Set(sessionsDb.getArchivedSessions().map((session) => session.session_id)),
      new Set(['root', 'child', 'grandchild', 'sibling']),
    );
  });
});

test('deleting Codex history blocks retained references and permits deleting the confirmed branch', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    await mkdir(workspacePath);
    const rootFile = path.join(workspacePath, 'root.jsonl');
    const childFile = path.join(workspacePath, 'child.jsonl');
    const independentFile = path.join(workspacePath, 'independent.jsonl');
    const metadata = (payload: unknown) => JSON.stringify({ type: 'session_meta', payload }) + '\n';
    const rootContents = metadata({ id: 'root' });
    await writeFile(rootFile, rootContents);
    await writeFile(childFile, metadata({
      id: 'child-native',
      history_base: { thread_id: 'root', end_byte_offset: Buffer.byteLength(rootContents) },
    }));
    await writeFile(independentFile, metadata({ id: 'external-native', forked_from_id: 'root' }));
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', undefined, undefined, rootFile);
    sessionsDb.createForkedSession({
      sessionId: 'child', forkedFromSessionId: 'root', provider: 'codex', projectPath: workspacePath,
      providerSessionId: 'child-native', jsonlPath: childFile, customName: 'Referenced child', model: null, effort: null,
    });
    sessionsDb.createSession('external', 'codex', workspacePath, 'Other session', undefined, undefined, independentFile);
    sessionsDb.updateSessionIsArchived('child', true);

    const previewResponse = await fetch(`${endpoint}/removal?force=true`);
    assert.equal(previewResponse.status, 200);
    const { data: preview } = await previewResponse.json() as SessionRemovalPreviewResponse;
    assert.equal(preview.sessionCount, 2);
    assert.equal(preview.archivedDescendantCount, 1);
    assert.deepEqual(preview.singleBlockers, [{ sessionId: 'child', title: 'Referenced child' }]);
    assert.deepEqual(preview.branchBlockers, []);
    const single = await fetch(`${endpoint}?force=true`, { method: 'DELETE' });
    assert.equal(single.status, 409);
    const { error: singleError } = await single.json() as SessionRemovalErrorResponse;
    assert.equal(singleError.code, 'SESSION_HISTORY_IN_USE');
    assert.equal(await readFile(rootFile, 'utf8'), rootContents);

    // A native reference can exist outside the recorded app tree and can
    // appear after the preview but before confirmation.
    await writeFile(independentFile, metadata({
      id: 'external-native',
      history_base: { thread_id: 'child-native', end_byte_offset: Buffer.byteLength(await readFile(childFile)) },
    }));
    const branchUrl = `${endpoint}?force=true&includeDescendants=true&expectedScope=${preview.scope}`;
    const blocked = await fetch(branchUrl, { method: 'DELETE' });
    assert.equal(blocked.status, 409);
    const { error: blockedError } = await blocked.json() as SessionRemovalErrorResponse;
    assert.equal(blockedError.code, 'SESSION_HISTORY_IN_USE');
    assert.ok(sessionsDb.getSessionById('child'));
    const refreshedResponse = await fetch(`${endpoint}/removal?force=true`);
    assert.equal(refreshedResponse.status, 200);
    const { data: refreshed } = await refreshedResponse.json() as SessionRemovalPreviewResponse;
    assert.deepEqual(refreshed.branchBlockers, [{ sessionId: 'external', title: 'Other session' }]);

    await writeFile(independentFile, metadata({ id: 'external-native', forked_from_id: 'child-native' }));
    const deleted = await fetch(branchUrl, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    const { data } = await deleted.json() as SessionRemovalResponse;
    assert.deepEqual(new Set(data.sessionIds), new Set(['root', 'child']));
    assert.deepEqual(data.activeSessionIds, ['root']);
    assert.equal(data.deletedFromDisk, true);
    assert.equal(sessionsDb.getSessionById('root'), null);
    assert.equal(sessionsDb.getSessionById('child'), null);
    assert.ok(sessionsDb.getSessionById('external'));
    await assert.rejects(readFile(rootFile), { code: 'ENOENT' });
    await assert.rejects(readFile(childFile), { code: 'ENOENT' });
    assert.ok(await readFile(independentFile));
  });
});

test('permanent deletion discovers a new native Codex fork before the watcher imports it', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const storage = path.join(workspacePath, 'sessions');
    const archive = path.join(workspacePath, 'archived_sessions');
    await mkdir(storage, { recursive: true });
    await mkdir(archive);
    const parentFile = path.join(storage, 'rollout-root.jsonl');
    const childFile = path.join(archive, 'rollout-new-child.jsonl');
    const metadata = (payload: unknown) => JSON.stringify({ type: 'session_meta', payload }) + '\n';
    const parentContents = metadata({ id: 'root' });
    await writeFile(parentFile, parentContents);
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', undefined, undefined, parentFile);
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    const preview = await fetch(`${endpoint}/removal?force=true`);
    assert.equal(preview.status, 200);
    const { data } = await preview.json() as SessionRemovalPreviewResponse;
    assert.deepEqual(data.singleBlockers, []);

    await writeFile(childFile, metadata({
      id: 'new-child',
      forked_from_id: 'root',
      history_base: { thread_id: 'root', end_byte_offset: Buffer.byteLength(parentContents) },
    }));
    const deletion = await fetch(`${endpoint}?force=true`, { method: 'DELETE' });
    assert.equal(deletion.status, 409);
    const { error } = await deletion.json() as SessionRemovalErrorResponse;
    assert.equal(error.code, 'SESSION_HISTORY_IN_USE');
    assert.equal(sessionsDb.getSessionById('new-child'), null);
    const refreshed = await fetch(`${endpoint}/removal?force=true`);
    const { data: updated } = await refreshed.json() as SessionRemovalPreviewResponse;
    assert.deepEqual(updated.singleBlockers.map((blocker) => blocker.sessionId), ['new-child']);
    assert.equal(await readFile(parentFile, 'utf8'), parentContents);
  });
});

test('a branch with an invalid transcript rolls back previously staged files', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    await mkdir(workspacePath);
    const rootFile = path.join(workspacePath, 'root.jsonl');
    const badFile = path.join(workspacePath, 'directory.jsonl');
    await writeFile(rootFile, 'root transcript');
    await mkdir(badFile);
    sessionsDb.createSession('root', 'claude', workspacePath, 'Root', undefined, undefined, rootFile);
    sessionsDb.createForkedSession({
      sessionId: 'child', forkedFromSessionId: 'root', provider: 'claude', projectPath: workspacePath,
      providerSessionId: 'child-native', jsonlPath: badFile, customName: 'Child', model: null, effort: null,
    });

    const previewResponse = await fetch(`${endpoint}/removal?force=true`);
    assert.equal(previewResponse.status, 200);
    const { data } = await previewResponse.json() as SessionRemovalPreviewResponse;
    const response = await fetch(`${endpoint}?force=true&includeDescendants=true&expectedScope=${data.scope}`, { method: 'DELETE' });
    assert.equal(response.status, 500);
    assert.equal(await readFile(rootFile, 'utf8'), 'root transcript');
    assert.ok(sessionsDb.getSessionById('root'));
    assert.ok(sessionsDb.getSessionById('child'));
  });
});

test('Claude history distinguishes a failed transcript read from an empty successful read', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const sessionId = 'claude-history-recovery';
    const transcriptPath = path.join(path.dirname(workspacePath), 'claude-history-recovery.jsonl');
    sessionsDb.createSession(sessionId, 'claude', workspacePath, 'Edited conversation',
      undefined, undefined, transcriptPath);
    const url = `${baseUrl}/api/providers/sessions/${sessionId}/messages`;

    const failed = await fetch(url);
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), {
      success: false,
      error: { code: 'CLAUDE_HISTORY_READ_FAILED', message: 'Could not read Claude session history.' },
    });

    await writeFile(transcriptPath, '');
    const empty = await fetch(url);
    assert.equal(empty.status, 200);
    const body = await empty.json() as { success: boolean; data: FetchHistoryResult };
    assert.equal(body.success, true);
    assert.deepEqual(body.data.messages, []);
    assert.equal(body.data.total, 0);
    assert.equal(body.data.hasMore, false);
  });
});
