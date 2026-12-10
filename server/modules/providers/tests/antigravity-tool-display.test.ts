import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { openAntigravityGeneratedImage } from '@/modules/providers/services/antigravity-media.service.js';
import { normalizeAntigravityToolCall, normalizeAntigravityToolResult, withAntigravityQuestionAnswers } from '@/shared/index.js';

test('AGY tools with a shared card get that card and the fields it reads', () => {
  const rows = [
    ['search_web', { query: 'acp elicitation', domain: 'github.com' }],
    ['update_steps', { steps: [{ title: 'List', status: 'done' }, { title: 'Run', status: 'in_progress' }, { title: 'Ask', status: 'pending' }] }],
    ['ask_question', { questions: [{ question: 'Color?', options: ['red', 'blue'], is_multi_select: false }] }],
    ['invoke_subagent', { Prompt: 'Draw a circle', Role: 'Image Generator', TypeName: 'image', Model: 'gemini-4-neon' }],
    ['write_file', { Path: '/b/plan.md', Content: '# Plan', ArtifactMetadata: { RequestFeedback: true, UserFacing: true } }],
    ['manage_task', { Action: 'status', TaskId: 'conv/task-6' }],
  ] as const;
  const shown = rows.map(([name, args]) => normalizeAntigravityToolCall(name, args, 'native'));
  assert.deepEqual(shown.map(({ toolName }) => toolName),
    ['WebSearch', 'update_steps', 'AskUserQuestion', 'Agent', 'ExitPlanMode', 'manage_task']);
  assert.equal((shown[0].toolInput as any).query, 'acp elicitation');
  assert.deepEqual((shown[1].toolInput as any).todos, [
    { content: 'List', activeForm: 'List', status: 'completed' },
    { content: 'Run', activeForm: 'Run', status: 'in_progress' },
    { content: 'Ask', activeForm: 'Ask', status: 'pending' },
  ]);
  assert.deepEqual((shown[2].toolInput as any).questions, [{
    question: 'Color?', header: '', multiSelect: false,
    options: [{ label: 'red', description: '' }, { label: 'blue', description: '' }],
  }]);
  assert.deepEqual(withAntigravityQuestionAnswers(shown[2].toolInput, 'A1: blue') as any, {
    ...(shown[2].toolInput as object), answers: { 'Color?': 'blue' },
  });
  assert.equal((shown[3].toolInput as any).description, 'Image Generator');
  assert.equal((shown[3].toolInput as any).subagent_type, 'image');
  assert.equal((shown[4].toolInput as any).plan, '# Plan', 'a plan written for review reads as the plan');
  assert.deepEqual(shown[5].toolInput, rows[5][1]);
});

test('AGY tool results lose the timing header and command wrapper, keeping failures visible', () => {
  const header = 'Created At: 2026-12-08T14:36:15+03:00\nCompleted At: 2026-12-08T14:36:15+03:00\n';
  assert.deepEqual(normalizeAntigravityToolResult('run_command',
    `${header}${header}Command exited with code 0.\n\nCommand output:\nhello\r\n`), { content: 'hello', isError: false });
  assert.deepEqual(normalizeAntigravityToolResult('run_command',
    `${header}Command exited with code 2.\n\nCommand output:\nno such file\r\n`), { content: 'Exit code 2\nno such file', isError: true });
  assert.deepEqual(normalizeAntigravityToolResult('read_file', `${header}Encountered error in step execution: file does not exist`, 'ERROR'),
    { content: 'file does not exist', isError: true });
  assert.deepEqual(normalizeAntigravityToolResult('run_command', `${header}Tool is running as a background task with task id: conv/task-8\n`
    + 'Task Description: python3 check.py\nTask logs are available at: file:///b/tasks/task-8.log\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS'),
  { content: 'Running in the background as task-8\nLog: /b/tasks/task-8.log', isError: false });
  assert.equal(normalizeAntigravityToolResult('search_web', `${header}Step was canceled`, 'CANCELED').isError, true);
});

test('AGY history reads the full transcript, pairs results by step and keeps system steps', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-full-transcript-'));
  try {
    const steps = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Do it' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', content: 'Running.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'rm -rf build', WaitMsBeforeAsync: 500 } }] },
      // The denied call has no result step; the next prompt follows it.
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Continue' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [
        { name: 'ask_question', args: { questions: [{ question: 'Color?', options: ['red', 'blue'], is_multi_select: false }] } },
        { name: 'read_file', args: { Path: '/p/missing.txt' } },
      ] },
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: x\nCompleted At: y\nA1: blue' },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: 'file does not exist',
        content: 'Created At: x\nCompleted At: y\nEncountered error in step execution: file does not exist' },
      { step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] timestamp=t sender=conv/task-8 '
        + 'priority=HIGH content=Task id "conv/task-8" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>' },
      { step_index: 7.5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] timestamp=t sender=system '
        + 'priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>' },
      { step_index: 8, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming from a compaction\n\nSummary.' },
      { step_index: 9, source: 'SYSTEM', type: 'ERROR_MESSAGE', error: 'API error (attempt 1): unexpected EOF' },
    ];
    await writeFile(path.join(root, 'transcript_full.jsonl'), steps.map((step) => JSON.stringify(step)).join('\n'));
    await writeFile(path.join(root, 'transcript.jsonl'), '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"clipped"}');
    const history = await new AntigravitySessionsProvider().fetchHistory('app', { jsonlPath: path.join(root, 'transcript.jsonl') });
    const rows = history.messages.map((message) => [message.kind, message.toolName ?? message.content ?? message.summary]);
    assert.deepEqual(rows, [
      ['text', 'Do it'], ['text', 'Running.'], ['tool_use', 'Bash'],
      ['tool_result', 'Bash'], ['text', 'Continue'],
      ['tool_use', 'AskUserQuestion'], ['tool_use', 'Read'], ['tool_result', 'AskUserQuestion'], ['tool_result', 'Read'],
      ['task_notification', 'Background task task-8 finished with exit code 0'],
      ['text', '# Resuming from a compaction\n\nSummary.'],
      ['error', 'API error (attempt 1): unexpected EOF'],
    ]);
    const [denied, answer, missing] = history.messages.filter((message) => message.kind === 'tool_result');
    assert.deepEqual([denied.isError, denied.content], [true, 'The step did not run.']);
    assert.deepEqual([answer.content, answer.isError], ['A1: blue', false]);
    assert.deepEqual([missing.content, missing.isError], ['file does not exist', true]);
    assert.equal(history.messages[1].model, 'gemini-4-hydrogen-high');
    assert.deepEqual((history.messages[5].toolInput as any).answers, { 'Color?': 'blue' });
    assert.equal(history.messages[10].isCompactSummary, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('AGY generate_image results carry the saved picture, served only from its conversation folder', async (context) => {
  const header = 'Created At: x\nCompleted At: y\n';
  const saved = '/home/u/.gemini/antigravity-cli/brain/conv-1/blue_circle_1795.jpg';
  assert.deepEqual(normalizeAntigravityToolResult('generate_image', `${header}Generated image is saved at ${saved}.`),
    { content: `Generated image is saved at ${saved}.`, isError: false, imagePath: saved });

  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-media-'));
  context.mock.method(os, 'homedir', () => home);
  try {
    const brain = path.join(home, '.gemini', 'antigravity-cli', 'brain');
    await mkdir(path.join(brain, 'conv-1', 'nested'), { recursive: true });
    await writeFile(path.join(brain, 'conv-1', 'pic.jpg'), 'jpeg');
    await writeFile(path.join(brain, 'conv-1', 'notes.md'), 'text');
    await writeFile(path.join(brain, 'conv-1', 'nested', 'deep.png'), 'png');
    await symlink(path.join(home, 'outside.png'), path.join(brain, 'conv-1', 'link.png')).catch(() => {});
    await writeFile(path.join(home, 'outside.png'), 'secret');
    const found = await openAntigravityGeneratedImage('conv-1', 'pic.jpg');
    assert.equal(found.status, 'found');
    if (found.status === 'found') { assert.equal(found.contentType, 'image/jpeg'); found.stream.destroy(); }
    assert.equal((await openAntigravityGeneratedImage('conv-1', 'notes.md')).status, 'invalid', 'only images');
    assert.equal((await openAntigravityGeneratedImage('..', 'pic.jpg')).status, 'invalid');
    assert.equal((await openAntigravityGeneratedImage('conv-1', '..%2Fx.png')).status, 'invalid');
    assert.equal((await openAntigravityGeneratedImage('conv-1', 'link.png')).status, 'missing', 'a link out of the folder is refused');
    assert.equal((await openAntigravityGeneratedImage('conv-1', 'none.png')).status, 'missing');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('AGY subagents run until they report, then the report becomes the card result', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-subagents-'));
  try {
    const launch = (id: string) => `Created At: x\nCompleted At: y\nCreated the following subagent:\n{\n  "conversationId":  "${id}"\n}\nThe subagent is running.`;
    const message = (sender: string, text: string) => `<SYSTEM_MESSAGE>\n[Message] timestamp=t sender=${sender} priority=HIGH content=${text}\n</SYSTEM_MESSAGE>`;
    const call = (prompt: string) => ({ name: 'invoke_subagent', args: { Prompt: prompt, Role: 'Portrait Illustrator', TypeName: 'image-generator' } });
    const steps = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Draw me' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [call('first'), call('second')] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: launch('sub-a') },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: launch('sub-b') },
      { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: message('sub-a', 'Generated image saved at: /b/pic.jpg') },
      { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: message('system', '[Notice] All your subagents and background tasks have been stopped due to server restart.') },
    ];
    await writeFile(path.join(root, 'transcript_full.jsonl'), steps.map((step) => JSON.stringify(step)).join('\n'));
    const history = await new AntigravitySessionsProvider().fetchHistory('app', { transcriptPath: path.join(root, 'transcript_full.jsonl') });
    const cards = history.messages.filter((m) => m.kind === 'tool_use');
    const results = history.messages.filter((m) => m.kind === 'tool_result');
    assert.deepEqual(cards.map((m) => [m.toolName, m.subagent?.id, m.subagent?.status, m.subagent?.type, m.subagent?.name]), [
      ['Agent', 'sub-a', 'completed', 'image-generator', 'Portrait Illustrator'],
      ['Agent', 'sub-b', 'stopped', 'image-generator', 'Portrait Illustrator'],
    ]);
    assert.deepEqual(results.map((m) => m.content), ['Generated image saved at: /b/pic.jpg', '']);
    assert.ok(results.every((m) => (m.toolUseResult as any)?.isAsync === true));
    assert.equal(history.messages.some((m) => m.kind === 'task_notification'), false, 'the report is folded into its card');
  } finally { await rm(root, { recursive: true, force: true }); }
});
