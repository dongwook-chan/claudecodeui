import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { BotCatalogProvider, BotChatTabs } from '@/modules/bots';
import { api } from '@/shared/api';
import { SessionProtectionProvider } from '@/shared/context/SessionProtectionContext';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

const bot = { id: 'a', name: 'QA', homePath: '/a', sessionId: 'home-a', provider: 'codex' };
const other = { ...bot, id: 'b', homePath: '/b', sessionId: 'home-b' };
const empty = { projects: [], approvals: [], notices: [], rules: [], suggestions: [] };
const ok = (data: unknown) => Response.json({ success: true, data });
const open = vi.fn();

function view(session = bot.sessionId, path = bot.homePath) {
  return <SessionProtectionProvider><BotCatalogProvider>
    <BotChatTabs project={{ projectId: 'p', displayName: 'Bot', fullPath: path }}
      session={{ id: session }} onOpen={open} onRefresh={vi.fn()} />
  </BotCatalogProvider></SessionProtectionProvider>;
}

beforeEach(() => {
  open.mockClear();
  vi.spyOn(api, 'runningSessions').mockImplementation(async () => ok({ sessions: [] }));
  vi.spyOn(api.bots, 'list').mockImplementation(async () => ok([bot, other]));
  vi.spyOn(api.bots, 'chats').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'activity').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => ok(empty));
});

afterEach(() => { vi.useRealTimers(); });

test('Home loads without a catalog row and shows only the earliest eligible future trigger', async () => {
  const now = Date.now();
  const rule = { id: 'r', kind: 'interval', enabled: 1, state: 'waiting', nextAt: now + 60000 };
  const nextAt = now + 120000;
  const rules = [
    { ...rule, enabled: 0 }, { ...rule, state: 'paused' }, { ...rule, state: 'running' },
    { ...rule, kind: 'once', state: 'sent' }, { ...rule, kind: 'worker', state: 'sent' },
    { ...rule, nextAt: now - 1 }, { ...rule, nextAt: now + 300000 },
    { ...rule, kind: 'calendar', nextAt, schedule: JSON.stringify({ days: [1], time: '08:00', zone: 'Asia/Seoul' }) },
  ].map((item, i) => ({ ...item, id: String(i) }));
  vi.mocked(api.bots.automations).mockImplementation(async () => ok({ ...empty, rules }));
  render(view());
  const toggle = await screen.findByRole('button', { name: /homeStatus.title/ });
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  fireEvent.click(toggle);
  const time = await screen.findByText((_, element) => element?.tagName === 'TIME');
  assert.equal(time.getAttribute('datetime'), new Date(nextAt).toISOString());
  assert.match(time.textContent!, /UTC|GMT|KST|[A-Z]{2,5}$/);
  assert.equal(document.querySelectorAll('time').length, 1);
  assert.deepEqual(vi.mocked(api.bots.automations).mock.calls.map(([id]) => id).filter(id => id !== 'a'), []);
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
});

const worker = (id: string, workerStatus: string, state = 'error') => ({
  id, kind: 'worker', workerSession: 's-' + id, prompt: id, state, workerStatus, enabled: 0, lastAt: 5,
});
const notice = (id: string, kind: string, dismissed = 0) => ({
  id: 'notice-' + id, kind, dismissed, createdAt: 5, message: 'message-' + id, workerSession: 's-' + id,
});
const region = () => within(screen.getByRole('region', { name: 'homeStatus.title' }));
const toggle = () => region().getByRole('button', { name: /homeStatus.title/ });
const rows = () => region().getAllByRole('button').slice(2);

const memory = (id: string) => ({
  ...notice(id, 'memory'), workerSession: null, workerTitle: null, reviewable: 1, applied: 0,
});

test('a newer Look Around notice leaves the pending memory review visible and opens its existing card', async () => {
  const look = { ...memory('look'), kind: 'look', reviewable: 0, createdAt: 6 };
  const data = { ...empty, notices: [look, memory('note')] };
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{ botId: 'a', unread: 2, approvals: 0 }]));
  vi.mocked(api.bots.automations).mockImplementation(async () => ok(data));
  const review = vi.spyOn(api.bots, 'reviewMemory').mockImplementation(async () => ok(data));
  const dismiss = vi.spyOn(api.bots, 'dismiss').mockImplementation(async () => ok(data));
  const mounted = render(view());
  const banner = within(await screen.findByRole('status'));
  assert.ok(banner.getByText(/message-look/));
  assert.ok(banner.getByRole('button', { name: 'reply' }));
  assert.match(toggle().textContent!, /homeStatus.memoryReview · message-note/);
  fireEvent.click(toggle());
  assert.equal(rows().length, 1);
  fireEvent.click(rows()[0]);
  const dialog = within(await screen.findByRole('dialog'));
  const card = dialog.getByText('message-note').closest('article')!;
  assert.ok(within(card).getByRole('button', { name: 'apply' }));
  await waitFor(() => assert.ok(document.activeElement === card));
  assert.deepEqual([review.mock.calls, dismiss.mock.calls, open.mock.calls], [[], [], []]);
  fireEvent.click(dialog.getByRole('button', { name: 'close' }));
  fireEvent.click(toggle());
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  mounted.rerender(view('side'));
  assert.equal(screen.queryByRole('region'), null);
  assert.equal(screen.queryByText(/message-note|message-look/), null);
});

test('each pending memory appears once after decisions and approvals and before worker replies and the next run', async () => {
  const notices = [
    memory('first'), memory('second'), notice('question', 'decision'), notice('done', 'worker'),
    { ...memory('read'), dismissed: 1 }, { ...memory('applied'), applied: 1 },
    { ...memory('unavailable'), reviewable: 0 }, { ...memory('failure'), kind: 'failure' },
  ];
  const rules = [worker('done', 'sent'),
    { id: 'r', kind: 'interval', prompt: 'Scheduled', enabled: 1, state: 'waiting', nextAt: Date.now() + 60000 }];
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{ botId: 'a', unread: 7, approvals: 1 }]));
  vi.mocked(api.bots.automations).mockImplementation(async () => ok({
    ...empty, notices, rules, approvals: [{ sessionId: 's-permission', title: 'Permission' }],
  }));
  render(view());
  await screen.findByText(/message-question/);
  fireEvent.click(toggle());
  assert.deepEqual(rows().map(row => row.textContent?.split(' · ')[0]), [
    'automation.decision', 'workerStatus.approval', 'homeStatus.memoryReview', 'homeStatus.memoryReview',
    'automation.finished', 'automation.next',
  ]);
  assert.deepEqual(rows().slice(2, 4).map(row => row.textContent?.split(' · ')[1]), ['message-first', 'message-second']);
  assert.equal(screen.getAllByText(/message-first/).length, 1);
  fireEvent.click(rows()[4]);
  assert.deepEqual(open.mock.calls, [['s-done']]);
  fireEvent.click(rows()[3]);
  const card = within(await screen.findByRole('dialog')).getByText('message-second').closest('article');
  await waitFor(() => assert.ok(document.activeElement === card));
});

test('explicit apply, undo and dismiss responses remove reviews without hiding the upcoming run', async () => {
  const notices = [memory('one'), memory('two')];
  const rules = [{ id: 'r', kind: 'once', enabled: 1, state: 'waiting', nextAt: Date.now() + 60000 }];
  const response = () => ok({ ...empty, notices, rules });
  vi.mocked(api.bots.automations).mockImplementation(async () => response());
  const review = vi.spyOn(api.bots, 'reviewMemory').mockImplementation(async (_, id, action) => {
    const applied = Number(action === 'apply');
    Object.assign(notices.find(item => item.id === id)!, { dismissed: 1, applied, reviewable: applied });
    return response();
  });
  const dismiss = vi.spyOn(api.bots, 'dismiss').mockImplementation(async (_, id) => {
    notices.find(item => item.id === id)!.dismissed = 1;
    return response();
  });
  render(view());
  await screen.findByText(/homeStatus.memoryReview · message-one/);
  fireEvent.click(toggle());
  fireEvent.click(rows()[0]);
  const dialog = within(await screen.findByRole('dialog'));
  const action = (id: string, name: string) =>
    within(dialog.getByText('message-' + id).closest('article')!).getByRole('button', { name });
  fireEvent.click(action('one', 'apply'));
  await dialog.findByRole('button', { name: 'undo' });
  assert.equal(rows().length, 2);
  assert.match(rows()[0].textContent!, /message-two/);
  fireEvent.click(action('one', 'undo'));
  await waitFor(() => assert.ok(!dialog.queryByRole('button', { name: 'undo' })));
  assert.equal(rows().length, 2);
  fireEvent.click(action('two', 'dismiss'));
  await waitFor(() => assert.equal(rows().length, 1));
  assert.ok(region().getByText('automation.next'));
  assert.deepEqual(review.mock.calls, [['a', 'notice-one', 'apply'], ['a', 'notice-one', 'undo']]);
  assert.deepEqual(dismiss.mock.calls, [['a', 'notice-two']]);
});

test('requests lead, current activity wins over dispatch failures and only the linked session opens', async () => {
  const rules = [
    worker('resolved', 'sent'), worker('continued', 'running'), worker('question', 'decision'),
    worker('permission', 'approval'), worker('stopped', 'stopped'), worker('failed', 'error'),
    worker('live', 'error'), worker('retry', 'running'), worker('recovered', 'sent'),
    worker('stale', 'sent'), worker('followup', 'decision'),
    { id: 'busy', kind: 'interval', state: 'busy', prompt: 'Build', enabled: 1, nextAt: Date.now() + 90000 },
  ];
  const notices = [
    notice('question', 'decision'), notice('resolved', 'decision', 1),
    notice('continued', 'workerFailure'), notice('live', 'workerFailure'),
    notice('recovered', 'workerFailure'), { ...notice('stale', 'worker'), createdAt: 2 },
    notice('removed', 'worker'), notice('read', 'worker', 1),
    { ...notice('read', 'worker'), id: 'older', createdAt: 1 },
  ];
  vi.mocked(api.runningSessions).mockImplementation(async () => ok({ sessions: [
    { sessionId: 's-live' }, { sessionId: 's-retry', queued: true }, { sessionId: 'unrelated' },
  ] }));
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{
    botId: 'a', approvals: 1, unread: 8, decisions: 1, workers: [{ sessionId: 's-live', title: 'Same' }],
  }]));
  vi.mocked(api.bots.automations).mockImplementation(async () => ok({
    ...empty, rules, notices, approvals: [{ sessionId: 's-permission', title: 'Same' }],
  }));
  render(view());
  await screen.findByText(/message-question/);
  fireEvent.click(toggle());
  const items = rows();
  assert.deepEqual(items.map(item => item.textContent?.split(' · ')[0]), [
    'automation.decision', 'automation.decision', 'workerStatus.approval',
    'workerStatus.running', 'workerStatus.running', 'workerStatus.stopped', 'automation.checkWorker',
    'homeStatus.queued', 'automation.state.busy', 'automation.finished', 'automation.finished', 'automation.next',
  ]);
  assert.doesNotMatch(document.body.textContent!, /workerFailure|resolved|read|stale|unrelated|message-live|message-continued/);
  for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10]) fireEvent.click(items[index]);
  assert.deepEqual(open.mock.calls.flat(), ['s-question', 's-followup', 's-permission', 's-continued', 's-live',
    's-stopped', 's-failed', 's-retry', 's-recovered', 's-removed']);
  fireEvent.click(items[8]);
  assert.ok(await screen.findByRole('dialog'));
  assert.equal(open.mock.calls.length, 10);
});

test('loading, failure, successful empty response and unknown status stay distinct', async () => {
  let reject!: (cause: Error) => void;
  vi.mocked(api.bots.automations).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  render(view());
  await screen.findByText('homeStatus.loading');
  await act(async () => reject(new Error('offline')));
  assert.ok(region().getByText('homeStatus.failed'));
  fireEvent.click(region().getByRole('button', { name: 'homeStatus.refresh' }));
  await screen.findByText('homeStatus.empty');
  vi.mocked(api.bots.automations).mockImplementation(async () => ok({ ...empty, rules: [worker('new', 'unknown')] }));
  fireEvent.click(toggle());
  fireEvent.click(region().getByRole('button', { name: 'homeStatus.refresh' }));
  await screen.findByText('homeStatus.unknown');
  assert.equal(region().queryByText('homeStatus.empty'), null);
});

test('unchanged zero-unread catalog ticks do not poll details, changed status and cleared approvals refresh Home', async () => {
  vi.useFakeTimers();
  let status = 'running';
  const details = vi.mocked(api.bots.automations).mockImplementation(async () => ok({
    ...empty, rules: [worker('task', status)],
    approvals: status === 'approval' ? [{ sessionId: 's-task', title: 'Approve' }] : [],
  }));
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{
    botId: 'a', unread: 0, approvals: Number(status === 'approval'), workers: [{ sessionId: 's-task', title: 'Task', status }],
  }]));
  await act(async () => { render(view()); });
  assert.match(toggle().textContent!, /workerStatus.running/);
  const initial = details.mock.calls.length;
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  await tick();
  assert.equal(details.mock.calls.length, initial);
  status = 'approval';
  await tick();
  assert.match(toggle().textContent!, /workerStatus.approval/);
  status = 'sent';
  await tick();
  assert.ok(region().getByText('homeStatus.empty'));
  assert.equal(region().queryByText(/Approve/), null);
});

test('side chats and ordinary projects never fetch the strip, and late results cannot cross bots', async () => {
  let complete!: (response: Response) => void;
  const load = vi.mocked(api.bots.automations).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const mounted = render(view('side'));
  await screen.findByRole('navigation');
  assert.equal(screen.queryByRole('region'), null);
  assert.equal(load.mock.calls.length, 0);
  mounted.rerender(view());
  await screen.findByText('homeStatus.loading');
  mounted.rerender(view(other.sessionId, other.homePath));
  await screen.findByText('homeStatus.empty');
  await act(async () => complete(ok({ ...empty, notices: [notice('previous', 'decision')] })));
  assert.ok(region().getByText('homeStatus.empty'));
  assert.deepEqual(load.mock.calls, [['a'], ['b']]);
  mounted.rerender(view('normal', '/ordinary'));
  assert.equal(screen.queryByRole('navigation'), null);
  assert.equal(load.mock.calls.length, 2);
});

test('a silent automation rolls forward on the existing catalog clock with no unread notice', async () => {
  vi.useFakeTimers();
  const due = Date.now() + 15000;
  const later = due + 3600000;
  const load = vi.mocked(api.bots.automations).mockImplementation(async () => ok({
    ...empty, rules: [{ id: 'r', kind: 'look', state: 'quiet', enabled: 1, nextAt: Date.now() < due ? due : later }],
  }));
  await act(async () => { render(view()); });
  fireEvent.click(toggle());
  const scheduled = () => document.querySelector('time')?.dateTime;
  assert.equal(scheduled(), new Date(due).toISOString());
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  assert.equal(scheduled(), new Date(later).toISOString());
  assert.equal(load.mock.calls.length, 2);
});

test('active Home and action-required checks use the original chat and the existing management dialog', async () => {
  vi.mocked(api.runningSessions).mockImplementation(async () => ok({ sessions: [
    { sessionId: 'home-a' }, { sessionId: 'home-b' }, { sessionId: 'side' },
  ] }));
  vi.mocked(api.bots.automations).mockImplementation(async () => ok({
    ...empty, rules: [{ id: 'r', kind: 'memory', enabled: 1, state: 'needsChat', nextAt: Date.now() + 3600000 }],
    notices: [{ ...notice('archived', 'decision'), workerSession: null }],
  }));
  render(view());
  await screen.findByText(/message-archived/);
  fireEvent.click(toggle());
  const items = rows();
  assert.deepEqual(items.map(item => item.textContent?.split(' · ')[0]),
    ['automation.decision', 'workerStatus.running', 'automation.state.needsChat', 'automation.next']);
  fireEvent.click(items[1]);
  fireEvent.click(items[0]);
  assert.ok(await screen.findByRole('dialog'));
  assert.deepEqual(open.mock.calls, [['home-a']]);
});

test('approval replacements with unchanged counts navigate to the latest session, even after a late refresh', async () => {
  vi.useFakeTimers();
  let sessionId = 'first';
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{ botId: 'a', unread: 0, approvals: 1 }]));
  const detail = vi.mocked(api.bots.automations).mockImplementation(async () => ok({
    ...empty, approvals: [{ sessionId, title: 'Permission' }],
  }));
  await act(async () => { render(view()); });
  fireEvent.click(toggle());
  fireEvent.click(rows()[0]);
  let finish!: (response: Response) => void;
  detail.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(region().getByRole('button', { name: 'homeStatus.refresh' }));
  sessionId = 'replacement';
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  await act(async () => finish(ok(empty)));
  fireEvent.click(rows()[0]);
  assert.deepEqual(open.mock.calls, [['first'], ['replacement']]);
});

test('recovery opens the original Home for active tasks, questions and failures without echoing the instruction', async () => {
  const rules = [{ id: 'r', kind: 'once', state: 'running', homeSession: 'active-home', prompt: 'Build' }];
  const notices = [
    { ...notice('question', 'decision'), workerSession: null, homeSession: 'question-home' },
    { ...notice('instruction', 'failure'), workerSession: null, homeSession: 'failed-home' },
    { ...notice('unavailable', 'failure'), workerSession: null, homeSession: null },
  ];
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{ botId: 'a', unread: 3, approvals: 0 }]));
  vi.mocked(api.bots.automations).mockImplementation(async () => ok({ ...empty, rules, notices }));
  render(view());
  const banner = within(await screen.findByRole('status'));
  assert.ok(banner.getByText(/checkHome/));
  fireEvent.click(toggle());
  for (const row of rows()) fireEvent.click(row);
  fireEvent.click(banner.getByText(/checkHome/));
  const dialog = within(await screen.findByRole('dialog'));
  assert.ok(dialog.getByText('checkHistory'));
  assert.doesNotMatch(document.body.textContent!, /message-instruction|message-unavailable|automation.finished/);
  const card = dialog.getByText('checkHome').closest('article')!;
  fireEvent.click(within(card).getByRole('button', { name: 'openOriginal' }));
  assert.deepEqual(open.mock.calls.flat(), ['question-home', 'active-home', 'failed-home']);
});

test('a side chat never redirects a recovered answer to the replacement Home', async () => {
  const notices = [
    { ...notice('saved', 'once'), workerSession: null, homeSession: null },
    { ...notice('linked', 'interval'), workerSession: null, homeSession: 'original-home' },
  ];
  vi.mocked(api.bots.automations).mockImplementation(async () => ok({ ...empty, notices }));
  render(view('side'));
  fireEvent.click(await screen.findByRole('button', { name: 'title' }));
  const saved = (await screen.findByText('message-saved')).closest('article')!;
  assert.deepEqual(within(saved).getAllByRole('button').map(button => button.textContent), ['dismiss']);
  fireEvent.click(screen.getByRole('button', { name: 'openOriginal' }));
  assert.deepEqual(open.mock.calls, [['original-home']]);
});
