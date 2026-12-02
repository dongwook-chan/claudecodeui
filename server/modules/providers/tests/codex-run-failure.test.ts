import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Codex } from '@openai/codex-sdk';
import type { Thread, ThreadEvent, ThreadOptions } from '@openai/codex-sdk';

import { sessionRuntimeFailuresDb, sessionsDb } from '@/modules/database/index.js';
import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext, SessionRuntimeFailure } from '@/shared/index.js';
import { createNormalizedMessage } from '@/shared/index.js';

const reply: ThreadEvent = { type: 'item.completed', item: { type: 'agent_message', id: 'reply', text: 'Done' } };
const complete: ThreadEvent = { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 } };

async function runFixture(
  t: test.TestContext,
  thread: Thread | ((options: ThreadOptions) => Thread),
  resumeThread?: (id: string, options: ThreadOptions) => Thread,
  onFrame?: (frame: NormalizedMessage) => void,
  preparation: Partial<ProviderRuntimeContext> = {},
) {
  const frames: NormalizedMessage[] = [];
  const failures: SessionRuntimeFailure[] = [];
  const logs: unknown[][] = [];
  t.mock.method(Codex.prototype, 'startThread', typeof thread === 'function' ? thread : () => thread);
  if (resumeThread) t.mock.method(Codex.prototype, 'resumeThread', resumeThread);
  t.mock.method(sessionRuntimeFailuresDb, 'record', (failure: SessionRuntimeFailure) => failures.push(failure));
  t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args));
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    isProviderInstalled: async () => true,
    normalizeMessage: (raw) => {
      const event = raw as Record<string, unknown>;
      return event.type === 'error' || event.type === 'turn_failed' || event.itemType === 'error'
        ? [createNormalizedMessage({ kind: 'error', provider: 'codex', content: 'Provider failure' })] : [];
    },
    ...preparation,
  };
  await codexRuntime.run('PRIVATE USER PROMPT', { sessionId: 'app-failure', cwd: process.cwd() }, {
    isWebSocketWriter: true, send: (frame) => {
      frames.push(frame as NormalizedMessage);
      onFrame?.(frame as NormalizedMessage);
    },
  }, context);
  return { frames, failures, logs };
}

function scripted(events: ThreadEvent[], error?: Error, abort = false): Thread {
  return { id: 'native-thread', async runStreamed() {
    return { events: (async function* () {
      for (const event of events) yield event;
      if (abort) codexRuntime.abort('app-failure');
      if (error) throw error;
    })() };
  } } as unknown as Thread;
}

for (const error of [new Error('stream aborted: ECONNRESET'), Object.assign(new Error('transport ended'), { name: 'AbortError' })]) {
  test(`transport ${error.name} is not mistaken for user cancellation`, async (t) => {
    const result = await runFixture(t, scripted([], error));
    assert.equal(result.frames.filter((frame) => frame.kind === 'error').length, 1);
    assert.equal(result.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 1).length, 1);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, 'CODEX_STREAM_ERROR');
    assert.equal(result.failures[0].diagnostics.errorName, error.name);
  });
}

for (const [events, expected] of [
  [[], 'CODEX_INCOMPLETE_STREAM'],
  [[reply], 'CODEX_INCOMPLETE_STREAM'],
  [[complete], 'CODEX_EMPTY_RESPONSE'],
] as const) {
  test(`stream end is a failure without a complete reply (${expected}, ${events.length})`, async (t) => {
    const result = await runFixture(t, scripted([...events]));
    assert.equal(result.failures[0]?.code, expected);
    assert.equal(result.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 1).length, 1);
  });
}

test('a complete reply remains successful and is not journaled', async (t) => {
  const result = await runFixture(t, scripted([reply, complete]));
  assert.equal(result.failures.length, 0);
  assert.equal(result.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 0).length, 1);
});

test('a nonfatal item error neither fails a recovered turn nor hides a later terminal error', async (t) => {
  const warning: ThreadEvent = { type: 'item.completed', item: { type: 'error', id: 'warning', message: 'Nonfatal' } };
  const recovered = await runFixture(t, scripted([warning, reply, complete]));
  assert.equal(recovered.failures.length, 0);
  assert.equal(recovered.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 0).length, 1);
  t.mock.restoreAll();
  const disconnected = await runFixture(t, scripted([warning], new Error('ECONNRESET')));
  assert.equal(disconnected.failures.length, 1);
  assert.equal(disconnected.frames.filter((frame) => frame.kind === 'error').length, 2);
});

test('a recovered top-level reconnect event is not a failed turn', async (t) => {
  const result = await runFixture(t, scripted([
    { type: 'error', message: 'Reconnecting... 1/2 (stream disconnected before completion)' }, reply, complete,
  ]));
  assert.equal(result.failures.length, 0);
  assert.equal(result.frames.filter((frame) => frame.kind === 'error').length, 0);
  assert.equal(result.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 0).length, 1);
});

for (const preparation of ['resolveResumeModel', 'getProviderModels'] as const) {
  test(`failure during ${preparation} is journaled before the SDK starts`, async (t) => {
    const result = await runFixture(t, scripted([complete]), undefined, undefined, {
      [preparation]: async () => { throw new Error('Preparation unavailable'); },
    });
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, 'CODEX_STREAM_ERROR');
    assert.equal(result.failures[0].diagnostics.eventCount, 0);
    assert.equal(result.failures[0].diagnostics.providerSessionId, null);
    assert.equal(result.frames.filter((frame) => frame.kind === 'error').length, 1);
    assert.equal(result.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 1).length, 1);
  });
}

for (const error of [undefined, new Error('aborted')]) {
  test(`Stop after turn.failed retains one failure with no second completion (${error ? 'throw' : 'return'})`, async (t) => {
    const result = await runFixture(t, scripted([{ type: 'turn.failed', error: { message: 'fatal' } }], error, true));
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, 'CODEX_TURN_FAILED');
    const errors = result.frames.filter((frame) => frame.kind === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].id, result.failures[0].id);
    assert.equal(result.frames.filter((frame) => frame.kind === 'complete').length, 0);
  });
}

test('actual Stop does not become a transport failure or duplicate completion', async (t) => {
  const result = await runFixture(t, scripted([], new Error('aborted'), true));
  assert.equal(result.failures.length, 0);
  assert.equal(result.frames.length, 0);
});

test('a fatal event cannot become success even if the stream exits normally', async (t) => {
  const result = await runFixture(t, scripted([{ type: 'error', message: 'fatal' }, reply, complete]));
  assert.equal(result.failures[0]?.code, 'CODEX_TURN_FAILED');
  assert.equal(result.frames.filter((frame) => frame.kind === 'error').length, 1);
  assert.equal(result.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 1).length, 1);
});

test('SDK exit after turn.failed produces one error and preserves process diagnostics without raw stderr', async (t) => {
  const result = await runFixture(t, scripted([{ type: 'turn.failed', error: { message: 'failed' } }],
    new Error('Codex Exec exited with code 7: PRIVATE STDERR sk-secret PRIVATE USER PROMPT ECONNRESET')));
  assert.equal(result.frames.filter((frame) => frame.kind === 'error').length, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].diagnostics.exitCode, 7);
  assert.equal(result.failures[0].diagnostics.transportCode, 'ECONNRESET');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE STDERR|sk-secret|PRIVATE USER PROMPT/);
});

test('a journal write failure still produces one visible error and completion', async (t) => {
  const thread = scripted([]);
  const original = sessionRuntimeFailuresDb.record;
  const runStreamed = thread.runStreamed.bind(thread);
  thread.runStreamed = async (...args) => {
    t.mock.method(sessionRuntimeFailuresDb, 'record', () => { throw new Error('disk unavailable'); });
    return runStreamed(...args);
  };
  try {
    const result = await runFixture(t, thread);
    assert.equal(result.frames.filter((frame) => frame.kind === 'error').length, 1);
    assert.equal(result.frames.filter((frame) => frame.kind === 'complete').length, 1);
  } finally { sessionRuntimeFailuresDb.record = original; }
});

for (const mode of ['exit-zero', 'exit-error', 'signal'] as const) {
  test(`real SDK subprocess reports ${mode} without a model request`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'codex-exit-fixture-'));
    try {
      const executable = path.join(root, 'codex-fixture');
      await writeFile(executable, `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>{\n`
        + `console.log(JSON.stringify({type:'thread.started',thread_id:'native-fixture'}));\n`
        + (mode === 'exit-zero' ? '' : mode === 'signal'
          ? `process.kill(process.pid,'SIGTERM');\n`
          : `process.stderr.write('stream aborted ECONNRESET PRIVATE STDERR');process.exitCode=7;\n`)
        + `});\n`);
      await chmod(executable, 0o700);
      const nativeThread = new Codex({ codexPathOverride: executable }).startThread();
      const result = await runFixture(t, nativeThread);
      assert.equal(result.failures.length, 1);
      assert.equal(result.frames.filter((frame) => frame.kind === 'error').length, 1);
      assert.equal(result.frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 1).length, 1);
      assert.equal(result.failures[0].diagnostics.exitCode, mode === 'exit-error' ? 7 : null);
      assert.equal(result.failures[0].diagnostics.signal, mode === 'signal' ? 'SIGTERM' : null);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE STDERR|PRIVATE USER PROMPT/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

const recoveryModes = ['resume', 'injected-context', 'legacy-user-input', 'partial-resume'];
const terminalErrorModes = ['structured-auth-error', 'structured-quota-error', 'structured-error'];
for (const mode of [
  ...recoveryModes, 'second-disconnect',
  'already-complete', 'completed-event', 'rollout-aborted', 'wrong-prompt', 'wire-only',
  'new-user-input', 'new-turn-same-prompt', ...terminalErrorModes, 'auth-stderr', 'stop',
]) {
  test(`Codex SDK interrupted turn: ${mode}`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'codex-resume-fixture-'));
    try {
      const executable = path.join(root, 'codex-fixture');
      const launches = path.join(root, 'launches.jsonl');
      const nativeId = '01a22b8b-7f14-7d52-9ef7-871f2a902606';
      const recovered = recoveryModes.includes(mode);
      const priorHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = root;
      t.after(() => {
        if (priorHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = priorHome;
      });
      await writeFile(executable, String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const mode = ${JSON.stringify(mode)};
const canRecover = ${JSON.stringify(recovered)};
const id = ${JSON.stringify(nativeId)};
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
const resumed = args.includes('resume');
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ args, prompt }) + '\n');
  const timestamp = new Date().toISOString();
  const dir = path.join(root, 'sessions', ...timestamp.slice(0, 10).split('-'));
  fs.mkdirSync(dir, { recursive: true });
  const write = (type, payload) => fs.appendFileSync(
    path.join(dir, 'rollout-test-' + id + '.jsonl'),
    JSON.stringify({ timestamp, type, payload }) + '\n',
  );
  const send = (type, payload = {}) => console.log(JSON.stringify({ type, ...payload }));
  const turn_id = resumed ? 'resume-id' : 'first-id';
  const wireUser = (text, kind) => write('response_item', { type: 'message', role: 'user',
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id, content_item_kinds: [kind] } });
  const userItem = (text, id = turn_id) => write('event_msg', { type: 'item_completed', turn_id: id,
    item: { type: 'UserMessage', content: [{ type: 'text', text, text_elements: [] }] } });
  const injectContext = () => {
    wireUser('# AGENTS.md instructions for /fixture\n\n<INSTRUCTIONS>Fixture guidance.</INSTRUCTIONS>',
      'agents_md.instructions');
    write('world_state', { full: true, state: {} });
  };
  if (!resumed) write('session_meta', { id });
  write('event_msg', { type: 'task_started', turn_id });
  if (mode === 'injected-context' && !resumed) injectContext();
  write('turn_context', { turn_id });
  const actualPrompt = mode === 'wrong-prompt' ? 'A different request' : prompt;
  wireUser(actualPrompt, mode === 'wire-only' ? 'agents_md.instructions' : 'user.text');
  if (mode === 'legacy-user-input') {
    write('event_msg', { type: 'user_message', message: actualPrompt });
  } else if (mode !== 'wire-only') {
    userItem(actualPrompt);
  }
  send('thread.started', { thread_id: id });
  send('turn.started');
  if (mode === 'injected-context' && !resumed) {
    write('response_item', { type: 'message', role: 'assistant', phase: 'commentary',
      content: [{ type: 'output_text', text: 'Working on it' }] });
    injectContext();
    send('item.completed', { item: { id: 'step', type: 'command_execution', command: 'fixture-only',
      aggregated_output: 'existing state', status: 'completed', exit_code: 0 } });
    injectContext();
  }
  if (mode === 'new-user-input') {
    userItem('A new user request');
    injectContext();
  }
  if (mode === 'new-turn-same-prompt') {
    write('event_msg', { type: 'task_started', turn_id: 'later-id' });
    wireUser(prompt, 'user.text');
    userItem(prompt, 'later-id');
  }
  if (mode === 'already-complete') {
    write('response_item', { type: 'message', role: 'assistant', phase: 'final_answer',
      content: [{ type: 'output_text', text: 'Already done' }] });
  }
  if (mode === 'completed-event') write('event_msg', { type: 'task_complete', turn_id });
  if (mode === 'rollout-aborted') write('event_msg', { type: 'turn_aborted', turn_id });
  if (mode === 'structured-auth-error') {
    send('turn.failed', { error: { message: 'Unauthorized' } });
  }
  if (mode === 'structured-quota-error') {
    send('turn.failed', { error: { message: 'Usage limit reached', code: 'usage_limit_reached' } });
  }
  if (mode === 'structured-error') send('error', { message: 'Connection closed' });
  if (mode === 'auth-stderr') console.error('HTTP 401 Unauthorized');
  if (mode === 'partial-resume') {
    send('item.completed', { item: { id: 'step', type: 'command_execution',
      command: 'fixture-only', aggregated_output: 'existing state', status: 'completed', exit_code: 0 } });
  }
  if (resumed && canRecover) {
    send('item.completed', { item: { id: 'reply', type: 'agent_message', text: 'Recovered reply' } });
    send('turn.completed', { usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } });
  } else {
    process.exitCode = 1;
  }
});
`);
      await chmod(executable, 0o700);
      t.mock.method(sessionsDb, 'getSessionByProviderSessionId', () => null);
      const fixture = new Codex({ codexPathOverride: executable });
      const resume = fixture.resumeThread.bind(fixture);
      const result = await runFixture(t, fixture.startThread.bind(fixture), resume, (frame) => {
        if (mode === 'stop' && frame.kind === 'session_created') codexRuntime.abort('app-failure');
      });
      const attempts = (await readFile(launches, 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; prompt: string });
      const attemptedResume = recovered || mode === 'second-disconnect';
      assert.equal(attempts.length, attemptedResume ? 2 : 1);
      assert.equal(attempts[0].prompt, 'PRIVATE USER PROMPT');
      assert.equal(result.frames.filter((frame) => frame.kind === 'session_created').length, 1);
      const completion = result.frames.filter((frame) => frame.kind === 'complete');
      assert.equal(completion.length, mode === 'stop' ? 0 : 1);
      if (attemptedResume) {
        assert.ok(attempts[1].args.includes('resume'));
        const resumeOffset = attempts[1].args.indexOf('resume');
        assert.equal(attempts[1].args[resumeOffset + 1], nativeId);
        assert.deepEqual(attempts[1].args.slice(0, resumeOffset), attempts[0].args);
        assert.match(attempts[1].prompt, /Continue the user request/);
        assert.match(attempts[1].prompt, /Do not repeat completed actions/);
        assert.doesNotMatch(attempts[1].prompt, /PRIVATE USER PROMPT/);
        assert.equal(result.frames.filter((frame) =>
          frame.kind === 'status' && frame.text === 'Resuming Codex').length, 1);
      }
      assert.equal(result.failures.length, recovered || mode === 'stop' ? 0 : 1);
      if (recovered) {
        assert.equal(completion[0].exitCode, 0);
        assert.equal(completion[0].actualSessionId, nativeId);
      } else if (mode !== 'stop') {
        assert.equal(completion[0].exitCode, 1);
        assert.equal(result.failures[0].diagnostics.exitCode, 1);
        assert.equal(result.failures[0].code, terminalErrorModes.includes(mode)
          ? 'CODEX_TURN_FAILED' : 'CODEX_STREAM_ERROR');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
