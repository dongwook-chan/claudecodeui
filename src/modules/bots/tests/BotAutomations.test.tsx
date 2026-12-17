import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import { BotAutomations } from '@/modules/bots/BotAutomations';
import { api } from '@/shared/api';
import type { BotSummary } from '@/shared/types';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const bot: BotSummary = { id: 'b', name: 'QA', homePath: '/bot', sessionId: 'home', provider: 'claude', model: '', effort: '' };

async function openDialog(provider = bot.provider, overrides = {}) {
  const data = { approvals: [], notices: [], projects: [], rules: [], ...overrides };
  const response = async () => Response.json({ success: true, data });
  vi.spyOn(api.bots, 'automations').mockImplementation(response);
  const create = vi.spyOn(api.bots, 'automate').mockImplementation(response);
  render(<BotAutomations bot={{ ...bot, provider }} home onOpen={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
  const trigger = await screen.findByLabelText('trigger') as HTMLSelectElement;
  assert.equal(trigger.value, 'interval');
  assert.equal(create.mock.calls.length, 0);
  return { trigger, create };
}

test('proactive checks offer only local sessions and send no external settings', async () => {
  const { trigger, create } = await openDialog();
  fireEvent.change(trigger, { target: { value: 'look' } });
  fireEvent.click(screen.getByLabelText('proactive'));
  assert.doesNotMatch(screen.getByRole('dialog').textContent!, /github|slack|linear|notConnected/i);
  assert.equal(screen.queryByPlaceholderText(/repository/), null);
  fireEvent.click(screen.getByLabelText('sessions'));
  assert.equal(create.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'add' }));
  await waitFor(() => assert.deepEqual(create.mock.calls, [['b', {
    kind: 'look', cadence: '4h', weekdaysOnly: true, zone, minutes: 60, prompt: '', proactive: true, sessions: true,
  }]]));
});

test.each(['2h', 'twice', 'morning', 'interval'])('custom schedule preserves %s on explicit save', async (cadence) => {
  const { trigger, create } = await openDialog();
  fireEvent.change(trigger, { target: { value: 'look' } });
  const schedule = screen.getByLabelText(/^cadence/) as HTMLSelectElement;
  assert.equal(schedule.value, '4h');
  assert.deepEqual(Array.from(schedule.options, option => option.value), ['4h', 'custom']);
  assert.equal(screen.queryByLabelText('customCadence'), null);
  fireEvent.click(screen.getByLabelText('weekdaysOnly'));
  fireEvent.change(schedule, { target: { value: 'custom' } });
  fireEvent.change(screen.getByLabelText('customCadence'), { target: { value: cadence } });
  if (cadence === 'interval') {
    assert.equal(screen.queryByLabelText('weekdaysOnly'), null);
    fireEvent.change(screen.getByLabelText('minutes'), { target: { value: '35' } });
  } else {
    assert.equal(screen.queryByLabelText('minutes'), null);
    assert.equal((screen.getByLabelText('weekdaysOnly') as HTMLInputElement).checked, false);
  }
  assert.equal(create.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'add' }));
  await waitFor(() => assert.deepEqual(create.mock.calls, [['b', {
    kind: 'look', cadence, weekdaysOnly: false, zone, minutes: cadence === 'interval' ? 35 : 60, prompt: '', proactive: false,
  }]]));
});

test('closing a draft does not schedule a check and memory needs an explicit save', async () => {
  const { trigger, create } = await openDialog();
  fireEvent.change(trigger, { target: { value: 'look' } });
  fireEvent.click(screen.getByRole('button', { name: 'close' }));
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
  fireEvent.change(await screen.findByLabelText('trigger'), { target: { value: 'memory' } });
  assert.equal(create.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'add' }));
  await waitFor(() => assert.deepEqual(create.mock.calls, [['b', {
    kind: 'memory', days: [0, 1, 2, 3, 4, 5, 6], zone, time: '03:00', prompt: '', minutes: 60, proactive: false,
  }]]));
});

test('existing rules show the saved schedule and local sources without exposing external settings', async () => {
  const { trigger, create } = await openDialog('codex', {
    sources: { sessions: true, github: 'example/project', slack: true, linear: true },
    rules: [{ id: 'r', kind: 'look', state: 'paused', detail: 'Local Git\nUnavailable: Slack, Linear', schedule: JSON.stringify({
      hours: [8, 13], days: [1, 2, 3, 4, 5], time: '08:00', zone: 'Asia/Seoul',
    }) }],
  });
  assert.ok(screen.getByText(/08:00, 13:00 Asia\/Seoul/));
  assert.doesNotMatch(screen.getByRole('dialog').textContent!, /example\/project|slack|linear/i);
  assert.ok(screen.getByText('sessions'));
  assert.ok(screen.getByText(/Local Git.*state.partial/));
  assert.ok(trigger.querySelector('option[value=look]:disabled'));
  assert.equal(create.mock.calls.length, 0);
});

test.each(['cursor', 'opencode', 'antigravity'] as const)('%s retains passive checks only', async (provider) => {
  const { trigger, create } = await openDialog(provider);
  assert.ok(trigger.querySelector('option[value=memory]:disabled'));
  fireEvent.change(trigger, { target: { value: 'look' } });
  assert.ok(screen.getByLabelText('proactive').hasAttribute('disabled'));
  assert.equal(create.mock.calls.length, 0);
});
