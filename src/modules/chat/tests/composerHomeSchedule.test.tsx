import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useMemo } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { BotCatalogProvider, BotChatTabs } from '@/modules/bots';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { api } from '@/shared/api';
import { resetChatDrafts } from '@/shared/chatDrafts';
import { SessionProtectionProvider } from '@/shared/context/SessionProtectionContext';
import type { BotSummary, SendMessageWithAck } from '@/shared/types';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
const bot = { id: 'b', homePath: '/bot', name: 'QA', provider: 'codex', sessionId: 'home', model: '', effort: '' } as const;
const other = { ...bot, id: 'c', homePath: '/other', name: 'Dev', provider: 'cursor', sessionId: 'other' } as const;
const empty = { rules: [], projects: [], approvals: [], notices: [], suggestions: [] };
const ok = (data: unknown) => Response.json({ success: true, data });
const send = vi.fn<SendMessageWithAck>(async () => 'accepted');
const fetchMock = vi.fn(async (_url: string) => Response.json([]));

function Composer({ target, id, running }: { target: BotSummary; id: string; running: boolean }) {
  const project = useMemo(() => ({ projectId: target.id, fullPath: target.homePath, displayName: target.name }), [target]);
  const state = useChatComposerState({
    selectedProject: project, selectedSession: { id }, currentSessionId: id, routeSessionId: id,
    provider: target.provider, permissionMode: 'default', cyclePermissionMode() {},
    resolvePermissionModeForProvider: () => 'default', currentProviderModel: 'test', currentProviderEffort: 'medium',
    isLoading: running, canAbortSession: false, tokenBudget: null, socketReady: true, isConnected: true,
    sendMessageWithAck: send, sendMessage: vi.fn(), scrollToBottom() {}, addMessage() {},
    setIsUserScrolledUp() {}, setPendingPermissionRequests() {},
  });
  return <>
    <BotChatTabs project={project} session={{ id }} onOpen={vi.fn()} onRefresh={vi.fn()} />
    <form aria-label="composer" onSubmit={state.handleSubmit}>
      <textarea aria-label="input" value={state.input} onChange={state.handleInputChange} />
    </form>
  </>;
}

function view(target: BotSummary = bot, id = target.sessionId!, running = false) {
  return <SessionProtectionProvider><BotCatalogProvider><Composer target={target} id={id} running={running} /></BotCatalogProvider></SessionProtectionProvider>;
}

async function submit(text: string) {
  await screen.findByRole('button', { name: 'title' });
  await submitComposer(text);
}

async function submitComposer(text: string) {
  fireEvent.change(screen.getByLabelText('input'), { target: { value: text } });
  await act(async () => { fireEvent.submit(screen.getByRole('form', { name: 'composer' })); });
}
const confirm = () => screen.getByRole('button', { name: 'confirm' }) as HTMLButtonElement;

beforeEach(() => {
  send.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(api.bots, 'list').mockImplementation(async () => ok([bot, other]));
  vi.spyOn(api.bots, 'chats').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'activity').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => ok(empty));
  vi.spyOn(api.bots, 'automate').mockImplementation(async (_, draft) =>
    ok({ ...empty, rules: [{ ...draft, id: 'r', enabled: 1, state: 'waiting', nextAt: draft.at ?? Date.now() + 60000 }] }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetChatDrafts(); });

test('a busy Home reviews before queueing, requires a future time and cancels without leaking to manual setup', async () => {
  render(view(bot, 'home', true));
  await submit('내일 3시에 빌드 결과 확인해 줘');
  assert.ok(confirm().disabled);
  const at = screen.getByLabelText('runAt');
  fireEvent.change(at, { target: { value: '2001-01-01T08:00' } });
  assert.ok(confirm().disabled);
  fireEvent.change(at, { target: { value: '2099-01-01T13:00' } });
  assert.ok(!confirm().disabled);
  fireEvent.click(screen.getByText('cancelReview'));
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
  assert.equal((await screen.findByLabelText('trigger') as HTMLSelectElement).value, 'interval');
  assert.equal((screen.getByLabelText('prompt') as HTMLTextAreaElement).value, '');
  assert.equal(send.mock.calls.length, 0);
  assert.equal(vi.mocked(api.bots.automate).mock.calls.length, 0);
  assert.ok(!fetchMock.mock.calls.some(([url]) => url.includes('queued-message')));
});

test('edited target, time zone and instruction save once, and a pending review cannot be replaced', async () => {
  const mounted = render(view());
  let finish!: (res: Response) => void;
  const save = vi.mocked(api.bots.automate).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await submit('Every weekday at 9 am summarize the build');
  assert.equal(save.mock.calls.length, 0);
  fireEvent.change(screen.getByLabelText('target'), { target: { value: other.id } });
  fireEvent.change(screen.getByLabelText('zone'), { target: { value: 'UTC' } });
  fireEvent.change(screen.getByLabelText(/^time/), { target: { value: '12:35' } });
  fireEvent.change(screen.getByLabelText('prompt'), { target: { value: 'edited' } });
  assert.match(screen.getByRole('dialog').querySelector('time')!.dateTime, /T12:35:00.000Z/);
  const form = confirm().form!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  fireEvent.keyDown(document, { key: 'Escape' });
  await submit('In 30 minutes check the tests');
  assert.ok(confirm().disabled);
  assert.equal(save.mock.calls.length, 1);
  const [id, { draftId, ...body }] = save.mock.calls[0];
  assert.equal(id, other.id);
  assert.match(draftId!, /^[a-f0-9]{32}$/);
  assert.deepEqual(body, { kind: 'calendar', zone: 'UTC', days: [1, 2, 3, 4, 5], time: '12:35',
    prompt: 'edited', homeSession: other.sessionId, minutes: 0, proactive: false });
  mounted.rerender(view(other));
  await act(async () => { finish(ok(empty)); });
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(send.mock.calls.length, 0);
});

test('failed save stays editable and explicit retry keeps the same id and displays the returned rule', async () => {
  const save = vi.mocked(api.bots.automate).mockRejectedValueOnce(new Error('offline'));
  render(view());
  await submit('Every 15 minutes check the tests');
  fireEvent.click(confirm());
  await screen.findByText('offline');
  assert.equal(save.mock.calls.length, 1);
  fireEvent.change(screen.getByLabelText('minutes'), { target: { value: '25' } });
  fireEvent.click(confirm());
  await screen.findByText('saved');
  assert.ok(within(screen.getByRole('dialog')).getByText('check the tests'));
  assert.equal(save.mock.calls.length, 2);
  assert.equal(save.mock.calls[1][1].minutes, 25);
  assert.equal(save.mock.calls[1][1].draftId, save.mock.calls[0][1].draftId);
  assert.equal(send.mock.calls.length, 0);
});

test('switching bot or side chat discards the review and keeps questions and side messages in chat', async () => {
  const mounted = render(view());
  await submit('In 30 minutes check the tests');
  assert.ok(confirm());
  mounted.rerender(view(other));
  assert.equal(screen.queryByRole('dialog'), null);
  await submit('내일 오후 3시에 빌드 결과 확인해 줘');
  assert.ok(confirm());
  mounted.rerender(view(other, 'side'));
  assert.equal(screen.queryByRole('dialog'), null);
  await submit('In 30 minutes check the tests');
  await waitFor(() => assert.equal(send.mock.calls.length, 1));
  mounted.rerender(view());
  await submit('How can I schedule a task?');
  await waitFor(() => assert.equal(send.mock.calls.length, 2));
  assert.equal(vi.mocked(api.bots.automate).mock.calls.length, 0);
});

test('an unresolved bot list keeps the request in the composer until Home is known', async () => {
  let resolve!: (response: Response) => void;
  vi.mocked(api.bots.list).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  render(view());
  const text = 'Every weekday at 9 am summarize the build';
  const input = screen.getByLabelText('input') as HTMLTextAreaElement;
  await submitComposer(text);
  assert.equal(input.value, text);
  assert.equal(send.mock.calls.length, 0);
  await act(async () => { resolve(ok([bot])); });
  await submit(text);
  assert.ok(confirm());
  assert.equal(send.mock.calls.length, 0);
});

test.each([
  {
    text: '매일 오전 9시에 빌드 결과를 알림으로 알려줘',
    prompt: '빌드 결과를 알림으로 알려줘',
    kind: 'calendar',
  },
  {
    text: 'Every 30 minutes check the build and send a reminder if it fails',
    prompt: 'check the build and send a reminder if it fails',
    kind: 'interval',
  },
])('reviews notification instructions before sending or queueing: $text', async ({ text, prompt, kind }) => {
  const mounted = render(view());
  const save = vi.mocked(api.bots.automate);
  const queue = vi.spyOn(api.user, 'appendQueuedMessage');
  const assertNoDispatch = () => {
    assert.equal(send.mock.calls.length, 0);
    assert.equal(queue.mock.calls.length, 0);
  };

  await submit(text);
  assertNoDispatch();
  assert.equal(save.mock.calls.length, 0);
  const field = within(screen.getByRole('dialog')).getByLabelText('prompt') as HTMLTextAreaElement;
  assert.equal(field.value, prompt);
  fireEvent.change(field, { target: { value: 'edited' } });
  assert.equal(field.value, 'edited');
  fireEvent.click(screen.getByText('cancelReview'));
  assert.equal(screen.queryByRole('dialog'), null);
  assertNoDispatch();
  assert.equal(save.mock.calls.length, 0);

  mounted.rerender(view(bot, 'home', true));
  await submit(text);
  assertNoDispatch();
  assert.equal(save.mock.calls.length, 0);
  fireEvent.click(confirm());
  await screen.findByText('saved');
  assert.equal(save.mock.calls.length, 1);
  const [id, draft] = save.mock.calls[0];
  assert.equal(id, bot.id);
  assert.equal(draft.homeSession, bot.sessionId);
  assert.equal(draft.kind, kind);
  assert.equal(draft.prompt, prompt);
  assert.ok(within(screen.getByRole('dialog')).getByText(prompt));
  assertNoDispatch();
});

test.each([
  '내일 오후 3시에 예약된 작업 목록 보여줘',
  '매일 오전 9시에 내 알림 목록 알려줘',
  'Every 30 minutes check my reminders',
  'Every Monday at 9 am show me my scheduled tasks',
])('an existing schedule lookup sends one unchanged Home message: %s', async text => {
  render(view());
  await submit(text);
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(vi.mocked(api.bots.automate).mock.calls.length, 0);
  await waitFor(() => assert.equal(send.mock.calls.length, 1));
  assert.equal(send.mock.calls[0][0].sessionId, bot.sessionId);
  assert.equal(send.mock.calls[0][0].content, text);
});

const uuid = '12345678-1234-1234-1234-123456789abc';

test.each(['/demo/repository', `/demo/repo-worktrees/bot-${uuid}`])('a failed catalog leaves %s in chat', async homePath => {
  vi.mocked(api.bots.list).mockRejectedValue(new Error('offline'));
  const project = { ...bot, id: 'regular', homePath, sessionId: 'ordinary' };
  await act(async () => { render(view(project)); });
  const text = 'In 30 minutes check the tests';
  await submitComposer(text);
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(vi.mocked(api.bots.automate).mock.calls.length, 0);
  await waitFor(() => assert.equal(send.mock.calls.length, 1));
  assert.equal(send.mock.calls[0][0].sessionId, project.sessionId);
  assert.equal(send.mock.calls[0][0].content, text);
});

test('a failed catalog protects a possible Home until retry identifies the session', async () => {
  const home = { ...bot, id: uuid, homePath: `/demo/.cloudcli-bots/${uuid}` };
  vi.mocked(api.bots.list).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(ok([home]));
  await act(async () => { render(view(home)); });
  const text = 'In 30 minutes check the tests';
  await submitComposer(text);
  assert.equal((screen.getByLabelText('input') as HTMLTextAreaElement).value, text);
  assert.equal(send.mock.calls.length, 0);
  assert.equal(screen.queryByRole('dialog'), null);
  fireEvent(window, new Event('online'));
  await submit(text);
  assert.ok(confirm());
  assert.equal(send.mock.calls.length, 0);
  assert.equal(vi.mocked(api.bots.automate).mock.calls.length, 0);
});
