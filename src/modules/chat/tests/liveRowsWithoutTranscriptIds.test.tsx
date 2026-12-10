import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

/**
 * Antigravity over ACP names a live tool call by its call id; the transcript
 * later numbers the same call by step. After the refresh the persisted copy
 * must replace the live one instead of the call showing twice.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const base = { provider: 'antigravity', sessionId: 'session-1' } as const;
const prompt = { ...base, id: 'session-1-0', kind: 'text', role: 'user', content: 'list files', timestamp: '2026-01-01T00:00:00.000Z' } as NormalizedMessage;
const persisted = [
  prompt,
  { ...base, id: 'session-1-1-thinking', kind: 'thinking', role: 'assistant', content: 'Listing.', timestamp: '2026-01-01T00:00:01.000Z' },
  { ...base, id: 'session-1-2-call', kind: 'tool_use', toolId: 'session-1-2-call', toolName: 'Bash',
    toolInput: { command: 'ls', CommandLine: 'ls' }, timestamp: '2026-01-01T00:00:01.000Z' },
  { ...base, id: 'session-1-2', kind: 'tool_result', toolId: 'session-1-2-call', content: 'a.txt', timestamp: '2026-01-01T00:00:02.000Z' },
] as NormalizedMessage[];
const live = [
  { ...base, id: 'live-thought', kind: 'thinking', role: 'assistant', content: 'Listing.', timestamp: '2026-01-01T00:00:01.000Z' },
  { ...base, id: 'session-1-call_9-call', kind: 'tool_use', toolId: 'session-1-call_9-call', toolName: 'Bash',
    toolInput: { CommandLine: 'ls', command: 'ls' }, timestamp: '2026-01-01T00:00:01.000Z' },
  { ...base, id: 'session-1-call_9', kind: 'tool_result', toolId: 'session-1-call_9-call', content: 'a.txt', timestamp: '2026-01-01T00:00:02.000Z' },
] as NormalizedMessage[];

const serve = (messages: NormalizedMessage[]) => sessionMessages.mockResolvedValue({
  ok: true,
  json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
});

beforeEach(() => {
  sessionMessages.mockReset();
});

afterEach(() => {
  vi.resetModules();
});

describe('live rows the transcript numbers differently', () => {
  it('give way to their persisted copies after the refresh', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    serve([prompt]);
    await act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });
    act(() => {
      for (const message of live) result.current.appendRealtime('session-1', message);
    });
    assert.equal(result.current.getMessages('session-1').filter((message) => message.kind === 'tool_use').length, 1);

    serve(persisted);
    await act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });
    assert.deepEqual(result.current.getMessages('session-1').map((message) => message.id), persisted.map((message) => message.id));
  });

  it('stay while the transcript does not have them yet', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    serve([prompt]);
    await act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });
    act(() => {
      for (const message of live) result.current.appendRealtime('session-1', message);
    });
    await act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });
    assert.deepEqual(result.current.getMessages('session-1').map((message) => message.id),
      [prompt.id, ...live.map((message) => message.id)]);
  });
});
