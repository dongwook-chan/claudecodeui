import assert from 'node:assert/strict';

import { act, render, renderHook, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import type { Project, ProjectSession, ProviderModelsDefinition } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

const fixture = vi.hoisted(() => ({
  catalog: {} as ProviderModelsDefinition,
  sessionModel: null as string | null,
  projectModel: null as string | null,
  saveModel: vi.fn(),
}));
const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: (provider: string) => okJson({ success: true, data: provider === 'codex' ? { models: fixture.catalog } : null }),
      capabilities: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: { model: fixture.sessionModel, effort: 'high', source: 'session' } }),
      projectSelection: () => okJson({ success: true, data: { model: fixture.projectModel, effort: 'high' } }),
      setSessionActiveModel: (...args: unknown[]) => { fixture.saveModel(...args); return okJson({ success: true, data: { model: args[2] } }); },
      createModel: () => okJson({ success: true, data: { model: fixture.catalog.OPTIONS.at(-1), models: fixture.catalog } }),
    },
  },
}));

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  writeUserPreference('selectedProvider', 'codex');
  fixture.catalog = {
    OPTIONS: [
      { value: 'gpt-6.2-astra', label: 'Astra 6.2' },
      { value: 'gpt-6.2-sol', label: 'Sol 6.2', effort: { default: 'low', values: [{ value: 'low' }, { value: 'high' }] } },
    ],
    DEFAULT: 'gpt-6.2-astra',
    SUPERSEDED_MODELS: { 'gpt-6.1-sol': 'gpt-6.2-sol', 'gpt-5.6-sol': 'gpt-6.2-sol' },
  };
  fixture.sessionModel = null;
  fixture.projectModel = null;
  fixture.saveModel.mockClear();
});

test('an obsolete browser default moves to its own latest family and keeps supported effort', async () => {
  localStorage.setItem('codex-model', 'gpt-6.1-sol');
  localStorage.setItem('codex-effort', 'high');
  const { result } = renderHook(() => useChatProviderState({ selectedSession: null, selectedProject: null }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'gpt-6.2-sol'));
  assert.equal(localStorage.getItem('codex-model'), 'gpt-6.2-sol');
  assert.equal(result.current.currentProviderEffort, 'high');
  assert.deepEqual(result.current.currentProviderModelOptions.map((option) => option.value), ['gpt-6.2-astra', 'gpt-6.2-sol']);
});

test('stale session replies and programmatic picks cannot restore the old version', async () => {
  fixture.sessionModel = 'gpt-6.1-sol';
  const selectedSession = { id: 'saved', __provider: 'codex' } as ProjectSession;
  const { result } = renderHook(() => useChatProviderState({ selectedSession, selectedProject: null }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'gpt-6.2-sol'));
  await act(async () => { await result.current.selectProviderModel('codex', 'gpt-6.1-sol'); });
  assert.deepEqual(fixture.saveModel.mock.calls[0], ['codex', 'saved', 'gpt-6.2-sol']);
  assert.equal(result.current.currentProviderModel, 'gpt-6.2-sol');
});

test('a new project chat inherits the latest version of the project selection', async () => {
  fixture.projectModel = 'gpt-6.1-sol';
  const selectedProject = { fullPath: '/repo' } as Project;
  const { result } = renderHook(() => useChatProviderState({ selectedSession: null, selectedProject }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'gpt-6.2-sol'));
  assert.equal(result.current.providerModels.codex, 'gpt-6.2-sol');
  assert.equal(result.current.currentProviderEffort, 'high');
});

test('a newer model discovered in a mutation replaces an already loaded session selection', async () => {
  fixture.sessionModel = 'gpt-6.1-sol';
  const selectedSession = { id: 'saved', __provider: 'codex' } as ProjectSession;
  const { result } = renderHook(() => useChatProviderState({ selectedSession, selectedProject: null }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'gpt-6.2-sol'));
  fixture.catalog = {
    OPTIONS: [{ value: 'gpt-6.3-sol', label: 'Sol 6.3' }], DEFAULT: 'gpt-6.3-sol',
    SUPERSEDED_MODELS: { 'gpt-6.1-sol': 'gpt-6.3-sol', 'gpt-6.2-sol': 'gpt-6.3-sol' },
  };
  await act(async () => { await result.current.providerModelActions.create('codex', { id: 'gpt-6.3-sol', model: 'Sol 6.3' }); });
  assert.equal(result.current.currentProviderModel, 'gpt-6.3-sol');
});

test('the actual composer menu offers the latest models and cannot select an older release', async () => {
  const selected = vi.fn();
  render(<ComposerModelMenu model="gpt-6.2-sol" modelOptions={fixture.catalog.OPTIONS} modelsLoading={false}
    effort="default" effortOptions={[]} onSelectEffort={() => {}} onSelectModel={selected} />);
  fireEvent.click(screen.getByRole('button', { name: 'Select model and reasoning effort' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Sol 6.2' }));
  assert.equal(screen.queryByText('gpt-6.1-sol'), null);
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Sol 6.2' }));
  assert.deepEqual(selected.mock.calls, [['gpt-6.2-sol']]);
});
