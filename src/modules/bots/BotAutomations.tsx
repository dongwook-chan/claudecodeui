import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { botWallClock } from '@common/botCalendar';
import { BotHomeStatus } from '@/modules/bots/BotHomeStatus';
import { useBotCatalog } from '@/modules/bots/context/useBotCatalog';
import { nextHomeRun, parseHomeSchedule } from '@/modules/bots/utils/homeSchedule';
import { usePaletteOps } from '@/modules/command-palette';
import { api, readApiJson } from '@/shared/api';
import type { BotActivity, BotSummary, BotTrigger } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';

type Props = {
  bot: BotSummary;
  home: boolean;
  onOpen: (id: string) => void;
  activeSessions?: ReadonlySet<string>;
  queuedSessions?: ReadonlySet<string>;
};
type ScheduleReview = { original: string; target: BotSummary; draft: BotTrigger; draftId: string };
const SCHEDULE_KINDS = ['interval', 'once', 'calendar'];
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const timeZones = (Intl as { supportedValuesOf?: (key: 'timeZone') => string[] }).supportedValuesOf?.('timeZone');
const zoneOptions = [...new Set([localZone, 'UTC', ...(timeZones ?? [])])].map(zone => <option key={zone}>{zone}</option>);

function localInput(draft: BotTrigger) {
  if (!draft.at || !draft.zone) return '';
  return new Date(botWallClock(draft.zone).wall(draft.at) + draft.at % 60000).toISOString().slice(0, 23);
}

const initial: BotTrigger = { kind: 'interval', minutes: 60, prompt: '', proactive: false };
const weekdays = Array.from({ length: 7 }, (_, i) =>
  new Date(2024, 0, 7 + i).toLocaleDateString(undefined, { weekday: 'short' }));

function describeSchedule(value: string) {
  const { days, time, zone, hours } = JSON.parse(value) as { days: number[]; time: string; zone: string; hours?: number[] };
  const times = hours?.map((hour) => String(hour).padStart(2, '0') + ':00').join(', ') ?? time;
  return days.map((day) => weekdays[day]).join(' ') + ' · ' + times + ' ' + zone;
}

const format = (time: number) => new Date(time).toLocaleString();

function needsMemoryReview(notice: BotActivity['notices'][number]) {
  return notice.kind === 'memory' && notice.reviewable === 1 && notice.applied === 0 && notice.dismissed === 0;
}

/** Bot chat controls, including a compact Home Chat inbox for unsolicited messages. */
export function BotAutomations({ bot, home, onOpen, activeSessions, queuedSessions }: Props) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots.automation' });
  const { t: workerStatus } = useTranslation('sidebar', { keyPrefix: 'bots.workerStatus' });
  const { bots, registerReview, activity, activityAt, refreshActivity } = useBotCatalog();
  const { insertComposerText } = usePaletteOps();
  const unread = activity.find((item) => item.botId === bot.id);
  // Manual management, a pending Home request and its saved list share one dialog.
  const [dialog, setDialog] = useState<{
    reviewId?: string;
    review?: ScheduleReview;
    saved?: { target: BotSummary; rules: BotActivity['rules'] };
  } | null>(null);
  const review = dialog?.review;
  const saved = dialog?.saved;
  const open = dialog !== null;
  function setOpen(show: boolean, reviewId?: string) {
    setDialog(show ? { reviewId } : null);
  }
  const reviewCard = useRef<HTMLElement>(null);
  // Only fetch full notices for the open bot.
  const [snapshot, setSnapshot] = useState<{ data: BotActivity; at: number; signal: string }>();
  const data = snapshot?.data;
  const now = Math.max(snapshot?.at ?? 0, activityAt);
  // Keep the last good snapshot available after a refresh fails.
  const [loadFailed, setLoadFailed] = useState(false);
  // Drafts are local until explicitly added.
  const [manualDraft, setManualDraft] = useState(initial);
  const draft = review?.draft ?? manualDraft;
  function setDraft(value: BotTrigger) {
    if (review) setDialog({ review: { ...review, draft: value } });
    else setManualDraft(value);
  }
  // Refresh relative previews while the form is open, including when a one-off expires.
  const [previewAt, setPreviewAt] = useState(0);
  const next = review && nextHomeRun(draft, previewAt);
  const validPrompt = !!draft.prompt.trim() && draft.prompt.length <= 4000 && !draft.prompt.includes('\0');
  const targetAvailable = review && bots?.some(item => item.id === review.target.id && item.sessionId === review.target.sessionId);
  useEffect(() => {
    if (!review?.draftId) return;
    const timer = window.setInterval(() => setPreviewAt(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [review?.draftId]);
  // Keep server errors visible until the next attempt.
  const [error, setError] = useState('');
  // Ignore stale poll results after mutations.
  const request = useRef(0);
  // Serialize user actions.
  const [busy, setBusy] = useState(false);
  // A submit can repeat before React commits the disabled button.
  const saving = useRef(false);
  useLayoutEffect(() => {
    if (!home || !bot.sessionId) return;
    return registerReview((path, session, text, attachments) => {
      if (path !== bot.homePath || session !== bot.sessionId) return 'chat';
      if (open || saving.current) return 'blocked';
      const parsed = parseHomeSchedule(text, Date.now(), localZone);
      if (!parsed) return 'chat';
      const draftId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
      setError(attachments ? t('textOnly') : '');
      setPreviewAt(Date.now());
      setDialog({ review: { original: text, target: bot, draft: parsed, draftId } });
      return 'opened';
    });
  }, [home, bot, open, registerReview, t]);
  const count = unread?.unread ?? 0;
  const approvals = unread?.approvals ?? 0;
  // Keep the inbox compact on a phone while still allowing access to every open card.
  const [expanded, setExpanded] = useState(false);
  const suggestion = data?.suggestions?.[0];
  const decisions = data?.notices.filter((notice) => notice.kind === 'decision' && !notice.dismissed) ?? [];
  const statuses = new Map(data?.rules.filter(rule => rule.workerSession).map(rule => [rule.workerSession, rule.workerStatus]));
  function noticeLabel(item: BotActivity['notices'][number]) {
    const current = item.kind === 'workerFailure' && item.workerSession && statuses.get(item.workerSession);
    return current ? workerStatus(current) : t(item.kind);
  }
  function noticeText(item: BotActivity['notices'][number]) {
    // Older failure notices contain the original instruction instead of a result.
    if (item.kind === 'failure') return t(item.homeSession ? 'checkHome' : 'checkHistory');
    if (item.kind === 'workerFailure') {
      if (!item.workerSession) return t('checkHistory');
      const status = statuses.get(item.workerSession);
      return status && status !== 'error' ? '' : t('checkWorker');
    }
    return item.message;
  }
  const notices = data?.notices.filter((notice) => notice.kind !== 'decision') ?? [];
  // Home already lists worker updates and pending memory reviews. Keep other notices in the banner.
  const latest = notices.find(notice => !notice.dismissed && !notice.workerSession && !needsMemoryReview(notice));
  const supported = ['claude', 'codex'].includes(bot.provider);

  // Activity may omit a bot with scheduled work and zero unread items. Reuse the
  // catalog and session updates without polling the detail endpoint for an idle Home.
  const sessions = [bot.sessionId, ...(unread?.workers ?? []).map(worker => worker.sessionId)];
  const signal = JSON.stringify([unread, sessions.filter(id => id && activeSessions?.has(id))]);
  const current = !loadFailed && snapshot?.signal === signal;
  const load = useCallback(() => {
    if (busy) return;
    const id = ++request.current;
    return api.bots.automations(bot.id)
      .then(response => readApiJson<{ data: BotActivity }>(response))
      .then(({ data }) => {
        if (request.current !== id) return;
        setSnapshot({ data, at: Date.now(), signal });
        setLoadFailed(false);
      })
      .catch(() => { if (request.current === id) setLoadFailed(true); });
  }, [busy, bot.id, signal]);

  useEffect(() => {
    if (!open && !home) return;
    const invalidate = () => { request.current++; };
    void load();
    const timer = open ? window.setInterval(load, 15000) : undefined;
    return () => { invalidate(); window.clearInterval(timer); };
  }, [open, home, load]);

  // A silent check can roll forward without a notice. Approvals can also
  // change sessions without changing count. Only revisit these on a new catalog tick.
  useEffect(() => {
    if (!home || open || !snapshot || snapshot.signal !== signal || snapshot.at >= activityAt) return;
    if (approvals || snapshot.data.rules.some(rule => rule.enabled && rule.nextAt <= activityAt && rule.state !== 'paused')) {
      void load();
    }
  }, [home, open, snapshot, signal, approvals, activityAt, load]);

  async function save(action: () => Promise<Response>, adding = false, draftText?: string) {
    if (busy || saving.current) return;
    saving.current = true;
    request.current++;
    setBusy(true);
    setError('');
    try {
      const { data } = await readApiJson<{ data: BotActivity }>(await action());
      if (!review || review.target.id === bot.id) {
        setSnapshot({ data, at: Date.now(), signal });
        setLoadFailed(false);
      }
      if (review) setDialog({ saved: { target: review.target, rules: data.rules } });
      else if (adding) setDraft(initial);
      refreshActivity();
      if (draftText) {
        setOpen(false);
        insertComposerText(draftText);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('failed'));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  function choose(kind: BotTrigger['kind']) {
    if (review) {
      setDraft({ kind, prompt: draft.prompt, zone: draft.zone, proactive: false, minutes: 0,
        ...(kind === 'calendar' ? { days: [], time: '' } : {}) });
    } else if (kind === 'look') {
      setDraft({ ...initial, kind, cadence: '4h', weekdaysOnly: true, zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } else if (kind === 'memory' || kind === 'calendar') {
      setDraft({ ...initial, kind, time: kind === 'memory' ? '03:00' : '09:00',
        days: kind === 'memory' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5],
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } else {
      setDraft({ ...initial, kind });
    }
  }

  function navigate(session: string) {
    setOpen(false);
    onOpen(session);
  }

  function reply(message: string) {
    setOpen(false);
    insertComposerText('\n' + message.split('\n').map((line) => '> ' + line).join('\n') + '\n\n');
  }

  return (
    <>
      <Button variant="ghost" size="icon" className="relative ml-auto size-8 shrink-0"
        title={t('title')} aria-label={t('title')} onClick={() => setOpen(true)}>
        <Zap />
        {(count > 0 || approvals > 0) && <span className="absolute right-0 top-0 size-2 rounded-full bg-primary" />}
      </Button>
      {home && bot.sessionId && (
        <BotHomeStatus now={now} homeId={bot.sessionId} data={current ? data : undefined} summary={unread}
          memoryReviews={notices.filter(needsMemoryReview)}
          activeSessions={activeSessions} queuedSessions={queuedSessions} failed={loadFailed}
          onRefresh={load} onOpen={onOpen} onManage={reviewId => setOpen(true, reviewId)} />
      )}
      {!home && !!unread?.decisions && (
        <button className="w-full truncate rounded-md bg-muted px-2 py-1 text-left text-xs font-medium" onClick={() => setOpen(true)}>
          {t('decision')} · {unread.decisions}
        </button>
      )}
      {!home && approvals > 0 && (
        <button className="w-full rounded-md bg-muted px-2 py-1 text-left text-xs font-medium" onClick={() => setOpen(true)}>
          {t('needs')} · {approvals}
        </button>
      )}
      {home && current && suggestion && count > 0 && (
        <button className="w-full truncate rounded-md bg-muted px-2 py-2 text-left text-xs" onClick={() => setOpen(true)}>
          <strong>{bot.name} · {t('suggestions')}</strong> · {suggestion.title}
        </button>
      )}
      {home && current && !suggestion && latest && count > 0 && (
        <div role="status" className="flex w-full items-center gap-1 rounded-md bg-muted px-2 text-xs">
          <button className="min-w-0 flex-1 truncate py-2 text-left" onClick={() => setOpen(true)}>
            <strong>{bot.name}</strong> · {noticeLabel(latest)} · {noticeText(latest)}
          </button>
          {latest.kind === 'look' && <Button size="sm" variant="ghost" onClick={() => reply(latest.message)}>{t('reply')}</Button>}
          <Button size="icon" variant="ghost" className="size-7" aria-label={t('dismiss')} disabled={busy}
            onClick={() => void save(() => api.bots.dismiss(bot.id, latest.id))}><X /></Button>
        </div>
      )}
      <Dialog open={open} onOpenChange={show => {
        if (review && saving.current) return;
        if (review) setError('');
        setOpen(show);
      }}>
        <DialogContent aria-labelledby="automations-title" initialFocusRef={reviewCard}
          className="grid max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg gap-3 overflow-y-auto p-5 text-sm">
          <DialogTitle id="automations-title" className="not-sr-only min-w-0 break-words pr-6 text-lg font-semibold">{review ? t('reviewTitle') : t('title')} · {review?.target.name ?? saved?.target.name ?? bot.name}</DialogTitle>
          {saved && <p role="status">{t('saved', { name: saved.target.name })}</p>}
          {(error || (loadFailed && !review && !saved)) && <p role="alert" className="text-destructive">{error || t('failed')}</p>}
          {open && data && !review && !saved && (
            <>
              {data.approvals.map((entry) => (
                <Button key={entry.sessionId} variant="outline" className="min-w-0" onClick={() => navigate(entry.sessionId)}>
                  <span className="truncate">{t('needs')} · {entry.title || t('home')}</span>
                </Button>
              ))}
              {decisions.length > 0 && (
                <section aria-label={t('decision')} className="min-w-0 space-y-2">
                  <h3 className="font-semibold">{t('decision')} · {decisions.length}</h3>
                  {decisions.map((item) => (
                    <article key={item.id} className="space-y-2 break-words rounded-md border p-3">
                      {item.workerTitle && <h4 className="font-medium">{item.workerTitle}</h4>}
                      <p className="whitespace-pre-wrap">{item.message}</p>
                      <div className="flex flex-wrap justify-end gap-1">
                        {item.homeSession
                          ? <Button size="sm" onClick={() => navigate(item.homeSession!)}>{t('openOriginal')}</Button>
                          : item.workerSession ? <Button size="sm" onClick={() => navigate(item.workerSession!)}>{t('answerWorker')}</Button>
                          : <span className="text-xs text-muted-foreground">{t('noWorkerSession')}</span>}
                        <Button size="sm" variant="outline" disabled={busy} onClick={() =>
                          void save(() => api.bots.dismiss(bot.id, item.id, true))}>{t('resolve')}</Button>
                      </div>
                    </article>
                  ))}
                </section>
              )}
              {!!data.suggestions?.length && (
                <section className="min-w-0 space-y-2" aria-label={t('suggestions')}>
                  <h3 className="font-semibold">{t('suggestions')} · {data.suggestions.length}</h3>
                  {data.suggestions.slice(0, expanded ? undefined : 3).map((card) => (
                    <article key={card.id} className="space-y-2 break-words rounded-lg border border-border p-3">
                      <h4 className="font-medium">{card.title}</h4>
                      <p className="text-xs text-muted-foreground">{card.why}</p>
                      <details className="text-xs">
                        <summary className="cursor-pointer">{t('preview')}</summary>
                        <p className="py-2">{card.ask}</p>
                      </details>
                      <div className="flex flex-wrap items-center gap-2">
                        {card.link && <a className="mr-auto text-xs underline" href={card.link}
                          target="_blank" rel="noopener noreferrer">{t('source')}</a>}
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() =>
                          void save(() => api.bots.decide(bot.id, card.id, 'dismiss'))}>{t('reject')}</Button>
                        {home ? (
                          <Button size="sm" disabled={busy} onClick={() =>
                            void save(() => api.bots.decide(bot.id, card.id, 'start'), false, card.ask)}>{t('start')}</Button>
                        ) : bot.sessionId && (
                          <Button size="sm" onClick={() => navigate(bot.sessionId!)}>{t('home')}</Button>
                        )}
                      </div>
                    </article>
                  ))}
                  {data.suggestions.length > 3 && <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>
                    {t(expanded ? 'less' : 'more')}
                  </Button>}
                </section>
              )}
              {notices.length > 0 && (
                <section className="max-h-52 space-y-2 overflow-y-auto">
                  {notices.map((item) => (
                    <article key={item.id} className="rounded-md bg-muted p-3"
                      ref={dialog.reviewId === item.id ? reviewCard : undefined} tabIndex={-1}>
                      <div className="text-xs text-muted-foreground">{noticeLabel(item)} · {format(item.createdAt)}</div>
                      {item.workerTitle && <p className="break-words font-medium">{item.workerTitle}</p>}
                      <p className="mt-1 whitespace-pre-wrap break-words">{noticeText(item)}</p>
                      {item.kind === 'workerFailure' && !item.workerSession && (
                        <p className="text-xs text-muted-foreground">{t('noWorkerSession')}</p>
                      )}
                      <div className="flex flex-wrap justify-end gap-1">
                        {item.homeSession && (
                          <Button size="sm" variant="outline" onClick={() => navigate(item.homeSession!)}>{t('openOriginal')}</Button>
                        )}
                        {item.workerSession && (
                          <Button size="sm" variant="outline" onClick={() => navigate(item.workerSession!)}>{t('openWorker')}</Button>
                        )}
                        {home && item.kind === 'look' && <Button size="sm" variant="ghost" onClick={() => reply(item.message)}>{t('reply')}</Button>}
                        {!home && !item.homeSession && bot.sessionId && (item.kind === 'look' || item.kind === 'memory') && (
                          <Button size="sm" variant="ghost" onClick={() => navigate(bot.sessionId!)}>{t('home')}</Button>
                        )}
                        {!!item.reviewable && (
                          <Button size="sm" variant="outline" disabled={busy} onClick={() =>
                            void save(() => api.bots.reviewMemory(bot.id, item.id, item.applied ? 'undo' : 'apply'))}>
                            {t(item.applied ? 'undo' : 'apply')}
                          </Button>
                        )}
                        {!item.dismissed && <Button size="sm" variant="ghost" disabled={busy}
                          onClick={() => void save(() => api.bots.dismiss(bot.id, item.id))}>{t('dismiss')}</Button>}
                      </div>
                    </article>
                  ))}
                </section>
              )}
            </>
          )}
          {open && !review && (saved?.rules ?? data?.rules)?.map((rule) => (
                <section key={rule.id} className="min-w-0 space-y-1 rounded-lg border border-border p-3">
                  <div className="font-medium">{t(rule.kind)} {rule.proactive ? '· ' + t('proactive') : ''}
                    {rule.minutes > 0 && ' · ' + t('every', { minutes: rule.minutes })}</div>
                  {rule.kind === 'look' && !saved && data?.sources?.sessions && (
                    <p className="text-xs text-muted-foreground">{t('sessions')}</p>
                  )}
                  {rule.schedule && <p className="text-xs text-muted-foreground">{describeSchedule(rule.schedule)}</p>}
                  <p className="break-words">{rule.prompt}</p>
                  <div className="text-xs text-muted-foreground">{rule.workerStatus
                      ? workerStatus(rule.workerStatus)
                      : t(rule.kind === 'worker' && rule.state === 'sent' ? 'finished' : 'state.' + rule.state)}
                    {rule.lastAt && ' · ' + format(rule.lastAt)}</div>
                  {!!rule.enabled && <p className="text-xs">{t('next')} · {format(rule.nextAt)}</p>}
                  {rule.detail && (
                    <p className="whitespace-pre-wrap break-words text-xs">
                      {/* Older Look Around results append a list of unavailable external sources. */}
                      {rule.kind === 'look'
                        ? rule.detail.replace(/(^|\n)Unavailable: .+$/, rule.state === 'partial' ? '' : '$1' + t('state.partial'))
                        : rule.detail}
                    </p>
                  )}
                  {!saved && <div className="flex flex-wrap justify-end gap-1">
                    {rule.workerSession && (
                      <Button size="sm" variant="outline" onClick={() => navigate(rule.workerSession!)}>{t('openWorker')}</Button>
                    )}
                    {['run', rule.enabled ? 'pause' : 'resume', 'remove'].map((action) => (
                      (action === 'remove' || (rule.kind !== 'worker' && !(rule.kind === 'once' && rule.state === 'sent') && (action !== 'run' || !!rule.enabled))) &&
                      <Button key={action} size="sm" variant="outline" disabled={busy || rule.state === 'running'}
                        onClick={() => void save(() => api.bots.control(bot.id, rule.id, action))}>
                        {t(action === 'run' && ['look', 'commit'].includes(rule.kind) ? 'check' : action)}
                      </Button>
                    ))}
                  </div>}
                </section>
              ))}
          {saved && (
            <div className="flex justify-end">
              <Button variant="outline" onClick={() => setOpen(false)}>{t('close')}</Button>
            </div>
          )}
          {open && (data || review) && !saved && (
              <form className="min-w-0 space-y-3" onKeyDown={event => {
                if (review && event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
              }} onSubmit={(event) => {
                event.preventDefault();
                if (!review) {
                  void save(() => api.bots.automate(bot.id, draft), true);
                  return;
                }
                const currentTime = Date.now();
                const upcoming = nextHomeRun(draft, currentTime);
                setPreviewAt(currentTime);
                if (!home || !targetAvailable || !upcoming || !validPrompt ||
                    (draft.kind === 'calendar' && upcoming !== next)) return;
                void save(() => api.bots.automate(review.target.id, {
                  ...draft, prompt: draft.prompt.trim(), draftId: review.draftId, homeSession: review.target.sessionId,
                }), true);
              }}>
                <fieldset className="min-w-0 space-y-3" disabled={!!review && busy}>
                {review && (
                  <>
                    <p className="max-h-24 overflow-y-auto break-words rounded-md bg-muted p-2">{review.original}</p>
                    <label className="block space-y-1">
                      <span>{t('target')}</span>
                      <select className="w-full rounded-md border border-input bg-background p-2" value={review.target.id}
                        onChange={event => {
                          const target = bots?.find(item => item.id === event.target.value);
                          if (target?.sessionId) setDialog({ review: { ...review, target } });
                        }}>
                        {!targetAvailable && <option disabled value={review.target.id}>{t('changed')}</option>}
                        {bots?.filter(item => item.sessionId && (targetAvailable || item.id !== review.target.id)).map(item => (
                          <option key={item.id} value={item.id}>{item.name} · {item.provider}</option>
                        ))}
                      </select>
                    </label>
                    {targetAvailable
                      ? <p className="break-all text-xs text-muted-foreground">{t('destination', { name: review.target.name })} · {review.target.sessionId}</p>
                      : <p role="alert">{t('changed')}</p>}
                    <label className="block space-y-1">
                      <span>{t('zone')}</span>
                      <select className="w-full rounded-md border border-input bg-background p-2" value={draft.zone}
                        onChange={event => {
                          const zone = event.target.value;
                          const local = localInput(draft);
                          setDraft({ ...draft, zone, ...(local ? { at: botWallClock(zone).instant(Date.parse(local + 'Z')) } : {}) });
                        }}>
                        {zoneOptions}
                      </select>
                    </label>
                  </>
                )}
                <label className="block space-y-1">
                  <span>{t('trigger')}</span>
                  <select className="w-full rounded-md border border-input bg-background p-2" value={draft.kind}
                    onChange={(event) => choose(event.target.value as BotTrigger['kind'])}>
                    {(review ? SCHEDULE_KINDS : [...SCHEDULE_KINDS, 'commit', 'look', 'memory', 'worker']).map((kind) => (
                      <option key={kind} value={kind} disabled={(kind === 'memory' && !supported) ||
                        (['look', 'memory'].includes(kind) && data?.rules.some((rule) => rule.kind === kind))}>
                        {t(kind)}
                      </option>
                    ))}
                  </select>
                </label>
                {draft.kind === 'look' && (
                  <>
                    <label className="block space-y-1">
                      <span>{t('cadence')} · {draft.zone}</span>
                      <select className="w-full rounded-md border border-input bg-background p-2"
                        value={draft.cadence === '4h' ? '4h' : 'custom'}
                        onChange={(event) => setDraft({ ...draft, cadence: event.target.value === '4h' ? '4h' : 'interval' })}>
                        <option value="4h">{t('frequency.4h')}</option>
                        <option value="custom">{t('custom')}</option>
                      </select>
                    </label>
                    {draft.cadence !== '4h' && (
                      <label className="block space-y-1">
                        <span>{t('customCadence')}</span>
                        <select className="w-full rounded-md border border-input bg-background p-2" value={draft.cadence}
                          onChange={(event) => setDraft({ ...draft, cadence: event.target.value })}>
                          {['interval', '2h', 'twice', 'morning'].map((key) => (
                            <option key={key} value={key}>{t('frequency.' + key)}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    {draft.cadence !== 'interval' && (
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={draft.weekdaysOnly}
                          onChange={(event) => setDraft({ ...draft, weekdaysOnly: event.target.checked })} />
                        {t('weekdaysOnly')}
                      </label>
                    )}
                  </>
                )}
                {draft.kind === 'worker' ? (
                  <>
                    <label className="block space-y-1">
                      <span>{t('project')}</span>
                      <select required className="w-full rounded-md border border-input bg-background p-2"
                        value={draft.projectId ?? ''} onChange={(event) => setDraft({ ...draft, projectId: event.target.value })}>
                        <option value="">{t('selectProject')}</option>
                        {data?.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                      </select>
                    </label>
                    <p className="text-xs text-muted-foreground">{t('workerHint')}</p>
                  </>
                ) : draft.days ? (
                  <>
                    <label className="block space-y-1">
                      <span>{t('time')} · {draft.zone}</span>
                      <Input type="time" required value={draft.time} onChange={(event) => setDraft({ ...draft, time: event.target.value })} />
                    </label>
                    <div className="flex flex-wrap gap-1">
                      {weekdays.map((name, index) => (
                        <button key={index} type="button" aria-pressed={draft.days?.includes(index)}
                          className="rounded-md border border-input px-2 py-1 text-xs aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                          onClick={() => {
                            const days = draft.days ?? [];
                            setDraft({ ...draft, days: days.includes(index) ? days.filter((n) => n !== index) : [...days, index].sort() });
                          }}>{name}</button>
                      ))}
                    </div>
                    {draft.kind === 'memory' && <p className="text-xs text-muted-foreground">{t('memoryHint')}</p>}
                  </>
                ) : draft.kind === 'once' ? (
                  <label className="block space-y-1">
                    <span>{review ? t('runAt') : t('at')}</span>
                    <Input key={draft.zone} required type="datetime-local" step={review ? 'any' : 60}
                      defaultValue={review ? localInput(draft) : undefined}
                      onChange={event => setDraft({ ...draft, at: review
                        ? botWallClock(draft.zone!).instant(Date.parse(event.target.value + 'Z'))
                        : Date.parse(event.target.value) })} />
                  </label>
                ) : draft.kind === 'look' && draft.cadence !== 'interval' ? null : (
                  <label className="block space-y-1">
                    <span>{t('minutes')}</span>
                    <Input required type="number" min={5} max={43200} value={draft.minutes || ''}
                      onChange={(event) => setDraft({ ...draft, minutes: Number(event.target.value) })} />
                  </label>
                )}
                {draft.kind === 'look' && (
                  <>
                    <p className="text-xs text-muted-foreground">{t('scan')}</p>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={draft.proactive} disabled={!supported}
                        onChange={(event) => setDraft({ ...draft, proactive: event.target.checked })} />
                      {t('proactive')}
                    </label>
                    <p className="text-xs text-muted-foreground">{t('suggest')}</p>
                    {draft.proactive && (
                      <fieldset className="min-w-0 space-y-2 rounded-md border border-border p-3">
                        <legend className="px-1 font-medium">{t('sources')}</legend>
                        <label className="flex items-center gap-2">
                          <input type="checkbox" checked={!!draft.sessions}
                            onChange={(event) => setDraft({ ...draft, sessions: event.target.checked })} />
                          {t('sessions')}
                        </label>
                        <p className="text-xs text-muted-foreground">{t('sourcesHint')}</p>
                      </fieldset>
                    )}
                  </>
                )}
                {draft.kind === 'commit' && <p className="text-xs text-muted-foreground">{t('git')}</p>}
                {draft.kind !== 'memory' && (draft.kind !== 'look' || draft.proactive) && (
                  <label className="block space-y-1">
                    <span>{draft.kind === 'look' ? t('focus') : draft.kind === 'worker' ? t('task') : t('prompt')}</span>
                    <textarea className="block w-full rounded-md border border-input bg-background p-2" rows={2} maxLength={4000}
                      required={draft.kind !== 'look'} value={draft.prompt}
                      onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
                  </label>
                )}
                {!['memory', 'worker', 'look'].includes(draft.kind) && <p className="text-xs text-muted-foreground">{t('cost')}</p>}
                {review && (next ? (
                  <p className="rounded-md bg-muted p-2 font-medium">
                    {t('next')} · <time dateTime={new Date(next).toISOString()}>
                      {new Date(next).toLocaleString(undefined, { timeZone: draft.zone, timeZoneName: 'short' })} · {draft.zone}
                    </time>
                    {draft.kind === 'interval' && ' · ' + t('every', { minutes: draft.minutes })}
                    {draft.days && ' · ' + draft.days.map(day => weekdays[day]).join(' ')}
                  </p>
                ) : <p role="alert" className="text-destructive">{t('fixTime')}</p>)}
                </fieldset>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" variant="outline" disabled={!!review && busy} onClick={() => {
                    if (review) setError('');
                    setOpen(false);
                  }}>{t(review ? 'cancelReview' : 'close')}</Button>
                  <Button type="submit" disabled={busy || draft.days?.length === 0 || (draft.kind === 'worker' && !draft.projectId)
                    || (!!review && (!targetAvailable || !next || !validPrompt))}>
                    {t(review ? 'confirm' : draft.kind === 'worker' ? 'delegate' : 'add')}
                  </Button>
                </div>
              </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
