import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { BotCatalogProvider, BotChatTabs } from '@/modules/bots';
import { api } from '@/shared/api';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set(),
  useQueuedSessionIdSet: () => new Set(),
}));

const bot = { name: 'Test', id: 'b', sessionId: 'home', provider: 'codex', model: 'default-model', effort: 'high', homePath: '/bot' };
const review = { ...bot, revision: 'a'.repeat(64), model: 'active-model', effort: 'low', enabled: 2, requiresSideQuestions: false };
const next = { ...bot, sessionId: 'new', provider: 'claude', model: 'other', effort: 'high' };
const ok = (data: unknown) => Response.json({ success: true, data });
const open = vi.fn();
const refresh = vi.fn();
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const select = (name: string) => screen.getByLabelText(name) as HTMLSelectElement;
const change = (name: string, value: string) => fireEvent.change(select(name), { target: { value } });

function view(id: string) {
  return <BotCatalogProvider><BotChatTabs project={{ projectId: 'p', displayName: 'Test', fullPath: '/bot' }}
    session={{ id }} onOpen={open} onRefresh={refresh} /></BotCatalogProvider>;
}

beforeEach(() => {
  open.mockClear();
  refresh.mockClear();
  vi.spyOn(api.bots, 'list').mockImplementation(async () => ok([bot]));
  vi.spyOn(api.bots, 'activity').mockImplementation(async () => ok([]));
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => ok({ rules: [], notices: [], approvals: [], suggestions: [] }));
  vi.spyOn(api.bots, 'homeAgent').mockImplementation(async () => ok(review));
  vi.spyOn(api.bots, 'switchAgent').mockImplementation(async () => ok(next));
  vi.spyOn(api.bots, 'chats').mockImplementation(async () => {
    const switched = open.mock.calls.length > 0;
    return ok([{ ...bot, title: 'Original', home: !switched }, ...(switched ? [{ ...next, home: true }] : [])]);
  });
  vi.spyOn(api.providers, 'models').mockImplementation(async provider => {
    const value = provider === 'codex' ? 'active-model' : 'other';
    return ok({ models: { OPTIONS: [{ value, label: value, effort: { values: [{ value: 'low' }, { value: 'high' }] } }] } });
  });
});

afterEach(() => {
  sessionStorage.removeItem('bot-previous:b');
  sessionStorage.removeItem('bot-chat:b');
});

async function chooseAgent() {
  fireEvent.click(await screen.findByRole('button', { name: 'switchAgent' }));
  await screen.findByText('active-model', { selector: 'option' });
  assert.equal(select('model').value, 'active-model');
  assert.equal(select('effort').value, 'low');
  assert.ok(button('startHome').disabled);
  change('agent', 'claude');
  await screen.findByText('other', { selector: 'option' });
  assert.equal(select('model').value, '');
  assert.ok(select('effort').disabled);
  change('model', 'other');
  fireEvent.click(screen.getByRole('checkbox'));
  change('effort', 'high');
  assert.ok(button('startHome').disabled);
  assert.ok(screen.getByText(/Codex · active-model · low/));
  assert.ok(screen.getByText(/Claude Code · other · high/));
  assert.ok(screen.getByText('agentHistory'));
  assert.ok(screen.getByText('agentSchedules'));
  fireEvent.click(screen.getByRole('checkbox'));
}

test('only Home offers a switch and cancel or restoring the same choice creates nothing', async () => {
  const mounted = render(view('other'));
  await screen.findByText('home');
  assert.equal(screen.queryByRole('button', { name: 'switchAgent' }), null);
  mounted.rerender(view('home'));
  await chooseAgent();
  change('agent', 'codex');
  assert.ok(button('startHome').disabled);
  fireEvent.click(button('cancel'));
  await chooseAgent();
  fireEvent.click(button('cancel'));
  assert.equal(vi.mocked(api.bots.switchAgent).mock.calls.length, 0);
  assert.equal(open.mock.calls.length, 0);
});

test('one reviewed change navigates to a fresh Home and keeps the old tab and new defaults', async () => {
  const mounted = render(view('home'));
  await chooseAgent();
  const apply = button('startHome');
  act(() => { apply.click(); apply.click(); });
  await waitFor(() => assert.deepEqual(open.mock.calls, [['new']]));
  assert.deepEqual(vi.mocked(api.bots.switchAgent).mock.calls, [['b', {
    sessionId: 'home', revision: review.revision, provider: 'claude', model: 'other', effort: 'high', confirmed: true,
  }]]);
  assert.equal(refresh.mock.calls.length, 1);
  mounted.rerender(view('new'));
  fireEvent.click(await screen.findByText(/previousHome · Codex · Original/));
  assert.deepEqual(open.mock.calls[1], ['home']);
  fireEvent.click(button('side'));
  await screen.findByText('other', { selector: 'option' });
  assert.equal(select('agent').value, 'claude');
  assert.equal(select('model').value, 'other');
  assert.equal(select('effort').value, 'high');
});

test('incompatible choices are disabled and a conflict never advances or retries the dialog', async () => {
  vi.mocked(api.bots.homeAgent).mockResolvedValue(ok({ ...review, requiresSideQuestions: true }));
  vi.mocked(api.bots.switchAgent).mockResolvedValue(Response.json({ error: { code: 'BOT_HOME_BUSY' } }, { status: 409 }));
  render(view('home'));
  await chooseAgent();
  assert.ok(select('agent').querySelector('option[value="cursor"]')?.hasAttribute('disabled'));
  fireEvent.click(button('startHome'));
  await screen.findByText('agentBusy');
  assert.ok(button('startHome').disabled);
  assert.equal(open.mock.calls.length, 0);
  assert.equal(vi.mocked(api.bots.switchAgent).mock.calls.length, 1);
});
