import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { useBotMentions } from '@/modules/chat/hooks/useBotMentions';
import { api, readApiJson } from '@/shared/api';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';

type Mentions = ReturnType<typeof useBotMentions>;
type Result = { sessionId: string; state: 'running' | 'completed' | 'failed'; reply: string | null };

function RequestCard({ row, update, dismiss }: Pick<Mentions, 'update' | 'dismiss'> & { row: Mentions['requests'][number] }) {
  const { t } = useTranslation('chat', { keyPrefix: 'botMention' });
  const { requestId, bot, state, sessionId } = row;
  // Only poll the visible conversation. A remount resumes reads, never the POST.
  useEffect(() => {
    if (state !== 'running' || !sessionId) return;
    let active = true;
    let timer: number;
    async function check() {
      try {
        const { data } = await readApiJson<{ data: Result }>(await api.bots.mentionStatus(bot.id, requestId));
        if (!active) return;
        if (data.sessionId !== sessionId) throw new Error('Unexpected session');
        if (data.state === 'running') timer = window.setTimeout(check, 2000);
        else update(requestId, { state: data.state, reply: data.reply ?? undefined });
      } catch {
        if (active) update(requestId, { state: 'failed' });
      }
    }
    void check();
    return () => { active = false; window.clearTimeout(timer); };
  }, [state, sessionId, requestId, bot.id, update]);

  return (
    <article className="rounded-lg border border-border bg-card px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="break-all">@{bot.name}</strong>
        <span className="break-all text-xs text-muted-foreground">{bot.provider} · {bot.id}</span>
        <span role="status" className={state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>{t(state)}</span>
        {sessionId && <a className="text-primary underline" href={'/session/' + encodeURIComponent(sessionId)}
          target="_blank" rel="noopener noreferrer">{t('open')}</a>}
        {state !== 'running' && state !== 'sending' &&
          <button type="button" className="ml-auto text-xs text-muted-foreground" onClick={() => dismiss(requestId)}>{t('dismiss')}</button>}
      </div>
      <p className="truncate text-xs text-muted-foreground">{row.content}</p>
      {row.reply && <p className="mt-1 whitespace-pre-wrap break-words">{row.reply}</p>}
    </article>
  );
}

function Review({ target, valid, confirm, cancel }: Mentions) {
  const { t } = useTranslation('chat', { keyPrefix: 'botMention' });
  const [content, setContent] = useState('');
  if (!target) return null;
  return (
    <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
      <DialogContent aria-labelledby="bot-request-title" aria-describedby="bot-sharing" className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-md space-y-3 overflow-y-auto p-5">
        <DialogTitle id="bot-request-title" className="not-sr-only break-words text-lg font-semibold">{t('title')} @{target.name}</DialogTitle>
        <div className="break-all text-xs text-muted-foreground">{[target.provider, target.model, target.id].filter(Boolean).join(' · ')}</div>
        <p id="bot-sharing" className="text-sm">{t('scope')}</p>
        <label className="block text-sm font-medium">
          {t('request')}
          <textarea className="mt-1 block w-full rounded-md border bg-background p-2 text-base" rows={4}
            value={content} onChange={event => setContent(event.target.value)} maxLength={8000} />
        </label>
        {!valid && <p role="alert" className="text-sm text-destructive">{t('changed')}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={cancel}>{t('cancel')}</Button>
          <Button type="button" disabled={!valid || !content.trim()} onClick={() => void confirm(content)}>{t('confirm')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function BotMentionPanel({ mentions }: { mentions: Mentions }) {
  return <>
    {mentions.target && <Review {...mentions} />}
    {mentions.requests.length > 0 && (
      <div className="chat-content-width mx-auto mb-2 max-h-[28dvh] space-y-2 overflow-y-auto">
        {mentions.requests.map(row => <RequestCard key={row.requestId} row={row} update={mentions.update} dismiss={mentions.dismiss} />)}
      </div>
    )}
  </>;
}
