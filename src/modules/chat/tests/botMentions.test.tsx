import assert from 'node:assert/strict';

import { act, createEvent, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useMemo } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { BotCatalogProvider } from '@/modules/bots';
import BotMentionPanel from '@/modules/chat/composer/BotMentionPanel';
import { useBotMentions } from '@/modules/chat/hooks/useBotMentions';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useFileMentions } from '@/modules/chat/hooks/useFileMentions';
import { api } from '@/shared/api';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { BotSummary, SendMessageWithAck } from '@/shared/types';

const project = { projectId: 'p', fullPath: '/project', displayName: 'Project' };
const bot = { id: 'b', name: '리뷰 Bot', homePath: '/bot', sessionId: 'home', provider: 'codex',
  model: '', effort: 'default', mentionRevision: 'a'.repeat(64) } as const;
const bots = [bot, { ...bot, id: 'c', mentionRevision: 'b'.repeat(64) }];
const ok = (data: unknown) => Response.json({ success: true, data });
const send = vi.fn<SendMessageWithAck>(async () => 'accepted');

beforeEach(() => {
  send.mockClear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
  vi.spyOn(api, 'getFiles').mockImplementation(async () => Response.json([]));
  vi.spyOn(api.bots, 'list').mockImplementation(async () => ok(bots));
  vi.spyOn(api.bots, 'activity').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'mention').mockImplementation(async () => ok({ sessionId: 'side' }));
  vi.spyOn(api.bots, 'mentionStatus').mockImplementation(async () => ok({ sessionId: 'side', state: 'completed', reply: 'Answer' }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resetChatDrafts(); });

test('the composer offers both same-name bots after a space without choosing one', async () => {
  const onSelectBot = vi.fn();
  const input = '@리뷰 Bot';
  const hook = renderHook(() => useFileMentions({
    selectedProject: project, input, setInput: vi.fn(), textareaRef: { current: null }, bots, onSelectBot,
  }));
  await act(async () => hook.result.current.setCursorPosition(input.length));
  assert.equal(hook.result.current.showFileDropdown, true);
  assert.equal(hook.result.current.filteredFiles.length, 2);
  assert.equal(onSelectBot.mock.calls.length, 0);
});

function Composer({ id, path, isLoading }: { id: string; path: string; isLoading: boolean }) {
  const selectedProject = useMemo(() => ({ ...project, fullPath: path }), [path]);
  const {
    botMentions, handleSubmit, textareaRef, input, handleInputChange, handleKeyDown,
    setAttachedFiles, attachedFiles, showFileDropdown, filteredFiles, selectFile,
  } = useChatComposerState({
    selectedProject, selectedSession: { id }, currentSessionId: id, routeSessionId: id,
    provider: 'claude', permissionMode: 'default', cyclePermissionMode() {},
    resolvePermissionModeForProvider: () => 'default', currentProviderModel: 'mock', currentProviderEffort: 'low',
    isLoading, canAbortSession: false, tokenBudget: null, socketReady: true, isConnected: true,
    sendMessageWithAck: send, sendMessage: vi.fn(), scrollToBottom() {}, addMessage() {},
    setIsUserScrolledUp() {}, setPendingPermissionRequests() {},
  });
  return <>
    <BotMentionPanel mentions={botMentions} />
    <form aria-label="chat" onSubmit={handleSubmit}>
      <textarea aria-label="composer" ref={textareaRef} value={input} onChange={handleInputChange}
        onKeyDown={handleKeyDown} />
      <button type="button" onClick={() => setAttachedFiles([new File(['private'], 'never.txt')])}>attach</button>
      {attachedFiles.map(file => <span key={file.name}>{file.name}</span>)}
    </form>
    {showFileDropdown && filteredFiles.map(row => {
      const key = 'bot' in row ? row.bot.id : row.path;
      return <button key={key} onClick={() => selectFile(row)}>{key}</button>;
    })}
  </>;
}
const view = (id = 'origin', path = project.fullPath, isLoading = false) =>
  <BotCatalogProvider><Composer id={id} path={path} isLoading={isLoading} /></BotCatalogProvider>;
const input = () => screen.getByLabelText('composer') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const press = (key: string) => fireEvent.keyDown(input(), { key });
const confirm = () => screen.getByRole('button', { name: 'Send to bot' }) as HTMLButtonElement;
const edit = (value: string) => fireEvent.change(screen.getByLabelText('Request to share'), { target: { value } });

test('IME Enter leaves same-name bot candidates and the draft untouched until explicit selection and confirmation', async () => {
  const queue = vi.spyOn(api.user, 'appendQueuedMessage');
  render(view());
  const draft = 'DRAFT @리뷰';
  fireEvent.compositionStart(input());
  type(draft);
  await screen.findByText('c');
  const uncancelled = fireEvent.keyDown(input(), { key: 'Enter', isComposing: true, keyCode: 229 });
  fireEvent.compositionEnd(input(), { data: '뷰' });
  assert.equal(send.mock.calls.length, 0);
  assert.equal(uncancelled, true);
  assert.equal(input().value, draft);
  assert.equal(screen.queryByRole('dialog'), null);
  assert.ok(screen.getByText('b'));
  assert.ok(screen.getByText('c'));

  // The first non-IME Enter should only highlight the first row.
  press('Enter');
  assert.equal(screen.queryByRole('dialog'), null);
  press('ArrowDown');
  press('Enter');
  edit('share only this');
  const calls = vi.mocked(api.bots.mention).mock.calls;
  assert.equal(calls.length, 0);
  fireEvent.click(confirm());
  await screen.findByText('Answer');
  assert.equal(calls.length, 1);
  const [id, { requestId, ...body }] = calls[0];
  assert.equal(id, 'c');
  assert.match(requestId, /^[a-f0-9]{32}$/);
  assert.deepEqual(body, { content: 'share only this', revision: bots[1].mentionRevision });
  assert.equal(send.mock.calls.length, 0);
  assert.equal(queue.mock.calls.length, 0);
});

test.each([{ isComposing: true }, { keyCode: 229 }])('IME Enter %o cannot accept a highlighted bot or send on cancel', async flags => {
  const queue = vi.spyOn(api.user, 'appendQueuedMessage');
  render(view('busy', project.fullPath, true));
  type('DRAFT @리뷰');
  await screen.findByText('c');
  press('ArrowDown');
  const enter = createEvent.keyDown(input(), { key: 'Enter', ...flags });
  await act(async () => { fireEvent(input(), enter); });
  assert.equal(queue.mock.calls.length, 0);
  assert.equal(enter.defaultPrevented, false);
  assert.equal(input().value, 'DRAFT @리뷰');
  assert.equal(screen.queryByRole('dialog'), null);
  press('Enter');
  edit('discard');
  fireEvent.click(screen.getByText('Cancel'));
  assert.equal(vi.mocked(api.bots.mention).mock.calls.length, 0);
  assert.equal(send.mock.calls.length, 0);
  assert.equal(queue.mock.calls.length, 0);
});

test('Escape restores ordinary desktop IME Enter even if the draft still matches a bot', async () => {
  render(view());
  const draft = 'DRAFT @리뷰';
  type(draft);
  await screen.findByText('c');
  press('Escape');
  assert.equal(screen.queryByText('c'), null);
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true, keyCode: 229 });
  await waitFor(() => assert.equal(send.mock.calls.length, 1));
  assert.equal(send.mock.calls[0][0].content, draft);
  assert.equal(vi.mocked(api.bots.mention).mock.calls.length, 0);
});

test('email, file, plain text and bot-side composers never select an implicit bot', async () => {
  vi.mocked(api.getFiles).mockImplementation(async () => Response.json([{ type: 'file', name: bot.name }]));
  const mounted = render(view());
  type('name@리뷰');
  await screen.findByText(bot.name);
  assert.equal(screen.queryByText('c'), null);
  type('@리뷰 Bot');
  await screen.findByText('c');
  fireEvent.click(screen.getByText(bot.name));
  assert.equal(input().value, bot.name + ' ');
  type('plain @리뷰 Bot text');
  press('Enter');
  await waitFor(() => assert.equal(send.mock.calls.length, 1));
  assert.equal(send.mock.calls[0][0].content, 'plain @리뷰 Bot text');
  mounted.rerender(view('side', '/bot'));
  type('@리뷰');
  await screen.findByText(bot.name);
  assert.equal(screen.queryByText('c'), null);
  assert.equal(vi.mocked(api.bots.mention).mock.calls.length, 0);
});

test('keyboard and click review only typed text, cancel and switching discard consent, results stay with origin', async () => {
  const mounted = render(view());
  const queue = vi.spyOn(api.user, 'appendQueuedMessage');
  fireEvent.click(screen.getByText('attach'));
  type('private draft @리뷰 Bot');
  await screen.findByText('c');
  press('Enter');
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(send.mock.calls.length, 0);
  press('ArrowDown');
  press('Enter');
  assert.ok(confirm().disabled);
  assert.equal(input().value, 'private draft ');
  assert.equal((screen.getByLabelText('Request to share') as HTMLTextAreaElement).value, '');
  edit('   ');
  assert.ok(confirm().disabled);
  edit('do not send');
  fireEvent.submit(screen.getByRole('form', { name: 'chat' }));
  fireEvent.click(screen.getByText('Cancel'));
  type('private draft @리뷰');
  fireEvent.click(await screen.findByText('c'));
  edit('discard');
  mounted.rerender(view('elsewhere'));
  mounted.rerender(view());
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(vi.mocked(api.bots.mention).mock.calls.length, 0);

  let finish!: (response: Response) => void;
  vi.mocked(api.bots.mention).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  type('private draft @리뷰');
  fireEvent.click(await screen.findByText('c'));
  const content = 'Only this\n@리뷰 Bot';
  edit(content);
  fireEvent.click(confirm());
  const calls = vi.mocked(api.bots.mention).mock.calls;
  assert.equal(calls.length, 1);
  const [id, { requestId, ...body }] = calls[0];
  assert.equal(id, 'c');
  assert.deepEqual(body, { content, revision: bots[1].mentionRevision });
  assert.match(requestId, /^[a-f0-9]{32}$/);
  assert.ok(screen.getByText('never.txt'));
  mounted.rerender(view('elsewhere'));
  await act(async () => finish(ok({ sessionId: 'side' })));
  assert.equal(screen.queryByRole('article'), null);
  assert.equal(vi.mocked(api.bots.mentionStatus).mock.calls.length, 0);
  mounted.rerender(view());
  await screen.findByText('Answer');
  assert.equal(screen.getByRole('link').getAttribute('href'), '/session/side');
  assert.deepEqual(vi.mocked(api.bots.mentionStatus).mock.calls, [['c', requestId]]);
  assert.equal(send.mock.calls.length, 0);
  assert.equal(queue.mock.calls.length, 0);
  assert.equal(calls.length, 1);
});

test('stale or deleted target cannot confirm and double confirmation consumes one request even on failure', async () => {
  const hook = renderHook(({ list }: { list: BotSummary[] }) => useBotMentions('origin', list), { initialProps: { list: bots } });
  act(() => hook.result.current.select(bot));
  for (const list of [[{ ...bot, mentionRevision: 'changed' }], []]) {
    hook.rerender({ list });
    await act(async () => hook.result.current.confirm('blocked'));
    assert.equal(hook.result.current.valid, false);
  }
  assert.equal(vi.mocked(api.bots.mention).mock.calls.length, 0);
  act(() => hook.result.current.cancel());
  hook.rerender({ list: bots });
  act(() => hook.result.current.select(bot));
  vi.mocked(api.bots.mention).mockRejectedValueOnce(new Error('offline'));
  const sendOnce = hook.result.current.confirm;
  await act(async () => { await Promise.all([sendOnce('a'), sendOnce('b')]); });
  assert.equal(vi.mocked(api.bots.mention).mock.calls.length, 1);
  assert.equal(hook.result.current.requests[0].state, 'failed');
  assert.equal(vi.mocked(api.bots.mentionStatus).mock.calls.length, 0);
});

test('a mismatched result is never displayed or redispatched', async () => {
  vi.mocked(api.bots.mentionStatus).mockResolvedValueOnce(ok({ sessionId: 'other', state: 'completed', reply: 'Wrong reply' }));
  render(view());
  type('@리뷰');
  fireEvent.click(await screen.findByText('c'));
  edit('request');
  fireEvent.click(confirm());
  await screen.findByText(/No automatic retry/);
  assert.equal(screen.queryByText('Wrong reply'), null);
  assert.equal(vi.mocked(api.bots.mention).mock.calls.length, 1);
});
