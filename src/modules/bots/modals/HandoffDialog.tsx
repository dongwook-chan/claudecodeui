import { useEffect, useRef, useState } from 'react';
import { Forward, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useBotCatalog } from '@/modules/bots/context/useBotCatalog';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import type { BotSummary } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';

type Task = { id: string; sessionId: string; kind: 'worker' | 'once'; prompt: string; revision: string };
type Receipt = {
  id: string; sourceSession: string | null; prompt: string | null; targetId: string; name: string | null;
  requestId: string; sessionId: string | null; state: 'running' | 'completed' | 'failed'; reply: string | null;
};
type Board = { tasks: Task[]; receipts: Receipt[] };

function pendingTasks(key: string) {
  return (sessionStorage.getItem(key) || '').split(' ').filter(Boolean);
}

function SessionLink({ id, label }: { id: string; label: string }) {
  return <a href={'/session/' + encodeURIComponent(id)} target="_blank" rel="noopener noreferrer"
    className="break-all text-primary underline">{label} ↗</a>;
}

/** BotChatTabs opens the task picker and its server-backed receipt history in any bot chat. */
export function HandoffDialog({ bot }: { bot: BotSummary }) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots.transfer' });
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="ghost" size="icon" className="size-8 shrink-0" title={t('openHandoff')} aria-label={t('openHandoff')}
      onClick={() => setOpen(true)}><Forward /></Button>
    {open && <Panel bot={bot} close={() => setOpen(false)} />}
  </>;
}

function Panel({ bot, close }: { bot: BotSummary; close: () => void }) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots.transfer' });
  const { bots, refreshBots } = useBotCatalog();
  const targets = bots?.filter(row => row.id !== bot.id && row.mentionRevision && row.sessionId) ?? [];
  const [board, setBoard] = useState<Board>();
  const [task, setTask] = useState<Task>();
  const [target, setTarget] = useState<BotSummary>();
  const [context, setContext] = useState('');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');
  const [version, reload] = useState(0);
  // Save only the task identifier. After a lost POST, even a reload may only read its receipt.
  const key = 'bot-handoff:' + bot.id;
  const [pending, setPending] = useState(() => pendingTasks(key));
  const valid = target && targets.some(row => row.id === target.id && row.mentionRevision === target.mentionRevision);

  useEffect(() => {
    if (task) return;
    let active = true;
    let timer: number;
    async function read() {
      try {
        const { data } = await readApiJson<{ data: Board }>(await api.bots.handoffs(bot.id));
        if (!active) return;
        setBoard(data);
        const waiting = pendingTasks(key);
        const remaining = waiting.filter(id => !data.receipts.some(row => row.id === id));
        if (remaining.length !== waiting.length) {
          if (remaining.length) sessionStorage.setItem(key, remaining.join(' '));
          else sessionStorage.removeItem(key);
          setPending(remaining);
        }
        if (data.receipts.some(row => row.state === 'running')) timer = window.setTimeout(read, 2000);
      } catch {
        if (active) setError('failed');
      }
    }
    void read();
    void refreshBots();
    return () => { active = false; window.clearTimeout(timer); };
  }, [bot.id, key, task, version, refreshBots]);

  async function submit() {
    if (!task || !review || !valid || !target?.mentionRevision || pending.includes(task.id) || sending.current) return;
    sending.current = true;
    setBusy(true);
    const waiting = [...pending, task.id];
    sessionStorage.setItem(key, waiting.join(' '));
    setPending(waiting);
    try {
      await readApiJson(await api.bots.handoff(bot.id, {
        taskId: task.id, revision: task.revision, targetId: target.id,
        targetRevision: target.mentionRevision, context: context.trim(), confirmed: true,
      }));
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.status >= 400 && cause.status < 500) {
        sessionStorage.setItem(key, pending.join(' '));
        setPending(pending);
        setError('changed');
      }
    } finally {
      setBoard(undefined);
      setReview(false);
      setTask(undefined);
      setTarget(undefined);
      setContext('');
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={show => { if (!show && !sending.current) close(); }}>
      <DialogContent aria-labelledby="handoff-title" className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-md grid-cols-1 space-y-3 overflow-y-auto p-5 text-sm">
        <DialogTitle id="handoff-title" className="not-sr-only min-w-0 break-words pr-6 text-lg font-semibold">
          {t('openHandoff')} · {bot.name}
        </DialogTitle>
        {!task ? <>
          <div className="flex items-center justify-between gap-2">
            <p>{t('pick')}</p>
            <Button variant="ghost" size="icon" aria-label={t('refresh')} onClick={() => { setError(''); reload(n => n + 1); }}>
              <RefreshCw />
            </Button>
          </div>
          {error && <p role="alert" className="text-destructive">{t(error)}</p>}
          {pending.map(id => <p key={id} role="status" className="break-words">{t('pending')} · {id.slice(0, 8)}</p>)}
          {board && !board.tasks.length && !board.receipts.length && !pending.length && <p className="text-muted-foreground">{t('empty')}</p>}
          {!!board?.tasks.length && <div className="max-h-[28dvh] min-w-0 space-y-2 overflow-y-auto">
            {board.tasks.map(row => <button type="button" key={row.id} disabled={pending.includes(row.id)}
              className="block w-full min-w-0 rounded-md border p-3 text-left hover:bg-muted disabled:opacity-50"
              onClick={() => { setError(''); setTask(row); }}>
              <span className="block text-xs text-muted-foreground">{t(row.kind)} · {t('done')} · {row.id.slice(0, 8)}</span>
              <span className="line-clamp-2 break-words">{row.prompt}</span>
            </button>)}
          </div>}
          {board?.receipts.map(row => <article key={row.requestId} className="min-w-0 space-y-2 rounded-md border p-3">
            <strong className="block break-all">{row.name && row.name + ' · '}{row.targetId.slice(0, 8)} · <span role="status">{t(row.state === 'failed' ? 'failure' : row.state)}</span></strong>
            <p className="line-clamp-2 break-words">{row.prompt || row.id}</p>
            <p className="break-all text-xs text-muted-foreground">{t('receipt')} · {row.requestId}</p>
            {row.reply && <p className="whitespace-pre-wrap break-words">{row.reply}</p>}
            <div className="flex flex-wrap gap-3">
              {row.sourceSession && <SessionLink id={row.sourceSession} label={t('source')} />}
              {row.sessionId && <SessionLink id={row.sessionId} label={t('destination')} />}
            </div>
          </article>)}
        </> : <>
          <div className="min-w-0 space-y-2 rounded-md bg-muted p-3">
            <strong>{t(task.kind)} · {t('done')}</strong>
            <p className="whitespace-pre-wrap break-words">{task.prompt}</p>
            <SessionLink id={task.sessionId} label={t('source') + ' · /session/' + task.sessionId} />
          </div>
          {review && target ? <div className="min-w-0 space-y-2">
            <strong className="block break-all">{t('target')} · {target.name}</strong>
            <p className="break-all text-xs">{[target.provider, target.model, target.id].filter(Boolean).join(' · ')}</p>
            {context.trim() && <p className="whitespace-pre-wrap break-words">{t('context')} · {context.trim()}</p>}
          </div> : <>
            <label className="block min-w-0">{t('target')}
              <select className="mt-1 block w-full rounded-md border bg-background p-2 text-base" value={target?.id || ''}
                onChange={event => setTarget(targets.find(row => row.id === event.target.value))}>
                <option value="">{t(targets.length ? 'choose' : 'none')}</option>
                {targets.map(row => <option key={row.id} value={row.id}>{row.name} · {row.provider} · {row.id}</option>)}
              </select>
            </label>
            <label className="block min-w-0">{t('context')}
              <textarea rows={3} maxLength={1000} value={context} className="mt-1 block w-full rounded-md border bg-background p-2 text-base"
                onChange={event => setContext(event.target.value)} />
            </label>
          </>}
          <p className="text-muted-foreground">{t('scope')}</p>
          {target && !valid && <p role="alert" className="text-destructive">{t('changed')}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            {review && <Button variant="ghost" disabled={busy} onClick={() => setReview(false)}>{t('edit')}</Button>}
            <Button variant="outline" disabled={busy} onClick={close}>{t('cancel')}</Button>
            {review ? <Button disabled={!valid || busy} onClick={() => void submit()}>{t('send')}</Button>
              : <Button disabled={!valid} onClick={() => setReview(true)}>{t('review')}</Button>}
          </div>
        </>}
      </DialogContent>
    </Dialog>
  );
}
