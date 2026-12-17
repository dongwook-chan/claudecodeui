import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { BotCatalogProvider, BotChatTabs } from '@/modules/bots';
import { api } from '@/shared/api';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set(), useQueuedSessionIdSet: () => new Set(),
}));

const bot = { id: 'source', sessionId: 'home', name: 'Bot', homePath: '/bot', provider: 'codex', mentionRevision: 'a' };
const target = { ...bot, id: 'target', sessionId: 'other', homePath: '/other', mentionRevision: 'b' };
const task = { id: 'job', kind: 'worker', sessionId: 'original', revision: 'r', prompt: 'Check output' };
const receipt = { id: 'job', targetId: target.id, requestId: 'request', sessionId: 'accepted', sourceSession: 'original',
  name: 'Bot', prompt: task.prompt, state: 'completed', reply: 'Result' };
const ok = (data: unknown) => Response.json({ success: true, data });
const button = (name: string) => screen.getByRole('button', { name });
function view() {
  return render(<BotCatalogProvider><BotChatTabs project={{ projectId: 'p', displayName: 'Bot', fullPath: '/bot' }}
    session={{ id: 'home' }} onOpen={vi.fn()} onRefresh={vi.fn()} /></BotCatalogProvider>);
}

beforeEach(() => {
  vi.spyOn(api.bots, 'list').mockImplementation(async () => ok([bot, target, { ...target, id: 'bad', mentionRevision: null }]));
  vi.spyOn(api.bots, 'activity').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => ok({ rules: [], notices: [], approvals: [], suggestions: [] }));
  vi.spyOn(api.bots, 'chats').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'handoffs').mockImplementation(async () => ok({ tasks: [task], receipts: [] }));
  vi.spyOn(api.bots, 'handoff').mockRejectedValue(new Error('Response lost'));
});

afterEach(() => sessionStorage.clear());

async function review() {
  fireEvent.click(await screen.findByRole('button', { name: 'openHandoff' }));
  fireEvent.click(await screen.findByText(task.prompt));
  assert.deepEqual(screen.getAllByRole('option').map(option => option.getAttribute('value')), ['', 'target']);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'target' } });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Details ' } });
  fireEvent.click(button('review'));
  assert.ok(screen.getByText(/Details/));
  assert.equal(screen.getByRole('link').getAttribute('href'), '/session/original');
}

test('cancel sends nothing and a lost response only triggers receipt reads, including after remount', async () => {
  const first = view();
  await review();
  fireEvent.click(button('cancel'));
  assert.equal(vi.mocked(api.bots.handoff).mock.calls.length, 0);
  await review();
  const send = button('send');
  fireEvent.click(send);
  fireEvent.click(send);
  await screen.findByText(/pending/);
  assert.deepEqual(vi.mocked(api.bots.handoff).mock.calls, [['source', {
    taskId: 'job', revision: 'r', targetId: 'target', targetRevision: 'b', context: 'Details', confirmed: true,
  }]]);
  first.unmount();
  view();
  fireEvent.click(await screen.findByRole('button', { name: 'openHandoff' }));
  await screen.findByText(/pending/);
  await waitFor(() => assert.ok((screen.getByText(task.prompt).closest('button') as HTMLButtonElement).disabled));
  vi.mocked(api.bots.handoffs).mockImplementation(async () => ok({ tasks: [], receipts: [receipt] }));
  fireEvent.click(button('refresh'));
  await screen.findByText('Result');
  assert.equal(screen.queryByText(/pending/), null);
  assert.deepEqual(screen.getAllByRole('link').map(link => link.getAttribute('href')), ['/session/original', '/session/accepted']);
  assert.equal(vi.mocked(api.bots.handoff).mock.calls.length, 1);
});

test('an unavailable target invalidates a preview and a failed receipt cannot be resubmitted', async () => {
  view();
  await review();
  vi.mocked(api.bots.list).mockImplementation(async () => ok([bot]));
  fireEvent.focus(window);
  await screen.findByText('changed');
  assert.ok((button('send') as HTMLButtonElement).disabled);
  fireEvent.click(button('cancel'));
  vi.mocked(api.bots.handoffs).mockImplementation(async () => ok({ tasks: [], receipts: [{ ...receipt, state: 'failed', reply: null }] }));
  fireEvent.click(button('openHandoff'));
  await screen.findByText('failure');
  assert.equal(screen.queryByRole('button', { name: /Check output/ }), null);
  assert.equal(vi.mocked(api.bots.handoff).mock.calls.length, 0);
});
