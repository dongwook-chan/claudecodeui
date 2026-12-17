import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { BotCatalogProvider, BotChatTabs } from '@/modules/bots';
import { api } from '@/shared/api';
import { SessionProtectionProvider } from '@/shared/context/SessionProtectionContext';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

const bot = { id: 'a', name: 'QA', homePath: '/a', sessionId: 'home-a', provider: 'codex' };
const other = { ...bot, id: 'b', homePath: '/b', sessionId: 'home-b' };
const empty = { projects: [], approvals: [], notices: [], rules: [] };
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
    'workerStatus.running', 'workerStatus.running', 'workerStatus.stopped', 'workerStatus.error',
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
