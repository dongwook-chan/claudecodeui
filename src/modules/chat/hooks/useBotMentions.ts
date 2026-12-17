import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { BotSummary } from '@/shared/types';

type Review = { scope: string; bot: BotSummary };
type MentionRequest = Review & {
  requestId: string;
  content: string;
  sessionId?: string;
  state: 'sending' | 'running' | 'completed' | 'failed';
  reply?: string;
};

/** Keep these requests out of ordinary sends, queues, edit history and synchronized drafts. */
export function useBotMentions(scope: string | null, bots: BotSummary[] | null) {
  const [review, setReview] = useState<Review | null>(null);
  const pending = useRef<Review | null>(null);
  const [requests, setRequests] = useState<MentionRequest[]>([]);
  const cancel = useCallback(() => {
    pending.current = null;
    setReview(null);
  }, []);
  // Switching away permanently discards an unconfirmed selection, even on return.
  if (review && review.scope !== scope) setReview(null);
  useLayoutEffect(() => () => { pending.current = null; }, [scope]);

  const select = useCallback((bot: BotSummary) => {
    if (!scope || pending.current) return;
    pending.current = { scope, bot };
    setReview(pending.current);
  }, [scope]);

  const update = useCallback((id: string, patch: Partial<Pick<MentionRequest, 'state' | 'sessionId' | 'reply'>>) => {
    setRequests(rows => rows.map(row => row.requestId === id ? { ...row, ...patch } : row));
  }, []);

  const valid = review && scope === review.scope && bots?.some(bot =>
    bot.id === review.bot.id && bot.name === review.bot.name && bot.mentionRevision === review.bot.mentionRevision);
  async function confirm(content: string) {
    if (!review || !valid || pending.current !== review || !content.trim() || !review.bot.mentionRevision) return;
    // Consume the review synchronously. A second click cannot allocate a new request id.
    cancel();
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    setRequests(rows => [{ ...review, requestId, content, state: 'sending' }, ...rows]);
    try {
      const response = await api.bots.mention(review.bot.id, { requestId, revision: review.bot.mentionRevision, content });
      const { data } = await readApiJson<{ data: { sessionId: string } }>(response);
      update(requestId, { sessionId: data.sessionId, state: 'running' });
    } catch {
      update(requestId, { state: 'failed' });
    }
  }

  return {
    select, cancel, confirm, update,
    target: review?.scope === scope ? review.bot : null,
    valid: Boolean(valid),
    requests: requests.filter(row => row.scope === scope),
    dismiss: (id: string) => setRequests(rows => rows.filter(row => row.requestId !== id)),
  };
}
