import { useId, useState } from 'react';
import { ArrowUpRight, ChevronDown, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { BotActivity, BotUnread } from '@/shared/types';

type Props = {
  data?: BotActivity;
  memoryReviews: BotActivity['notices'];
  now: number;
  summary?: BotUnread;
  homeId: string;
  activeSessions?: ReadonlySet<string>;
  queuedSessions?: ReadonlySet<string>;
  failed: boolean;
  onRefresh: () => void;
  onOpen: (sessionId: string) => void;
  onManage: (reviewId?: string) => void;
};

type Row = {
  key: string; label: string; title: string; session?: string | null; time?: number; kind?: string; reviewId?: string;
};

function statusRows({ data, memoryReviews, now, summary, homeId, activeSessions, queuedSessions }: Props): Row[] {
  if (!data) return [];
  const decisions: Row[] = [];
  const approvals: Row[] = [];
  const running: Row[] = [];
  const waiting: Row[] = [];
  const replies: Row[] = [];
  const requested = new Set<string>();
  const workers = new Map(summary?.workers?.map(worker => [worker.sessionId, worker]));
  const latest = new Map<string, BotActivity['notices'][number]>();
  let next: BotActivity['rules'][number] | undefined;

  // The API returns newest first. A dismissed response also supersedes older unread ones.
  for (const notice of data.notices) {
    const session = notice.workerSession;
    if (session && !latest.has(session)) latest.set(session, notice);
    if (notice.kind !== 'decision' || notice.dismissed) continue;
    decisions.push({ key: notice.id, label: 'automation.decision', title: notice.message, session: session ?? notice.homeSession });
    if (session) requested.add(session);
  }
  for (const { sessionId, title } of data.approvals) {
    approvals.push({ key: sessionId, label: 'workerStatus.approval', title: title || sessionId, session: sessionId });
    requested.add(sessionId);
  }

  function addActivity(session: string, title: string) {
    if (requested.has(session)) return true;
    if (queuedSessions?.has(session)) {
      waiting.push({ key: session, label: 'homeStatus.queued', title, session });
    } else if (activeSessions?.has(session)) {
      running.push({ key: session, label: 'workerStatus.running', title, session });
    } else return false;
    return true;
  }

  for (const rule of data.rules) {
    const { id: key, workerSession: session, state, kind, nextAt } = rule;
    const worker = session ? workers.get(session) : undefined;
    const title = worker?.title || rule.prompt || '';
    const item = { key, title, session, kind };
    if (kind === 'worker') {
      const notice = session ? latest.get(session) : undefined;
      if (session) latest.delete(session);
      // A continuation can be active or already answered while dispatch still says error.
      const status = rule.workerStatus ?? worker?.status ?? state;
      if (session && requested.has(session)) continue;
      if (status === 'approval') approvals.push({ ...item, label: 'workerStatus.approval' });
      else if (status === 'decision') decisions.push({ ...item, label: 'automation.decision' });
      else if (session && addActivity(session, title)) continue;
      else if (status === 'sent') {
        if (notice && !notice.dismissed && notice.kind !== 'decision' && notice.createdAt >= (rule.lastAt ?? 0)) {
          replies.push({ ...item, label: 'automation.finished' });
        }
      } else if (status === 'running') running.push({ ...item, label: 'workerStatus.running' });
      else if (status === 'error') waiting.push({ ...item,
        label: session ? 'automation.checkWorker' : 'automation.checkHistory' });
      else if (status === 'stopped' || status === 'interrupted') waiting.push({ ...item, label: 'workerStatus.stopped' });
      else if (status === 'waiting' && rule.enabled) waiting.push({ ...item, label: 'automation.state.waiting' });
      else waiting.push({ ...item, label: 'homeStatus.unknown' });
      continue;
    }
    if (state === 'running') {
      const original = rule.homeSession ?? homeId;
      if (!requested.has(original)) {
        if (queuedSessions?.has(original)) waiting.push({ ...item, label: 'homeStatus.queued', session: original });
        else running.push({ ...item, label: 'workerStatus.running', session: original });
      }
    } else if (['busy', 'needsChat', 'unavailable', 'partial', 'error', 'interrupted'].includes(state)) {
      waiting.push({ ...item, label: 'automation.state.' + state });
    }
    if (rule.enabled && !['paused', 'running', 'interrupted', 'stopped', 'error', 'expired'].includes(state)
      && !(kind === 'once' && state === 'sent') && nextAt > now && nextAt <= 8640000000000000
      && (!next || nextAt < next.nextAt)) next = rule;
  }

  if (!data.rules.some(rule => rule.kind !== 'worker' && rule.state === 'running' && (rule.homeSession ?? homeId) === homeId)) addActivity(homeId, '');
  // Removing a rule leaves its notice and its original session accessible.
  for (const [session, notice] of latest) {
    if (notice.dismissed || notice.kind === 'decision' || addActivity(session, notice.workerTitle || session)) continue;
    const item = { key: notice.id, title: notice.workerTitle || session, session };
    if (notice.kind === 'worker') replies.push({ ...item, label: 'automation.finished' });
    if (notice.kind === 'workerFailure') waiting.push({ ...item, label: 'automation.workerFailure' });
  }
  const reviews = memoryReviews.map(({ id, message }) => ({
    key: id, label: 'homeStatus.memoryReview', title: message, reviewId: id,
  }));
  const rows = [...decisions, ...approvals, ...reviews, ...running, ...waiting, ...replies];
  if (next) rows.push({ key: 'next', label: 'automation.next', title: next.prompt, time: next.nextAt, kind: next.kind });
  return rows;
}

/** BotAutomations shows the Home Chat snapshot here and handles reviews in its existing dialog. */
export function BotHomeStatus(props: Props) {
  const { t, i18n } = useTranslation('sidebar', { keyPrefix: 'bots' });
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const rows = statusRows(props);
  const message = props.failed ? 'failed' : !props.data ? 'loading' : 'empty';
  const format = (time: number) => new Date(time).toLocaleString(i18n?.language, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
  const title = (row: Row) => row.title || (row.kind ? t('automation.' + row.kind) : t('home'));
  const first = rows[0];
  return (
    <section className="w-full min-w-0 rounded-md bg-muted/60 text-xs" aria-label={t('homeStatus.title')}>
      <div className="flex items-center">
        <button type="button" className="flex min-h-8 min-w-0 flex-1 items-center gap-1 px-2 text-left"
          aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
          <ChevronDown className={`size-3.5 shrink-0 ${expanded ? 'rotate-180' : ''}`} />
          <strong className="shrink-0">{t('homeStatus.title')}</strong>
          {!first && <span className="truncate text-muted-foreground">{t('homeStatus.' + message)}</span>}
          {first && !expanded && <span className="truncate text-muted-foreground">
            {t(first.label)} · {first.time ? format(first.time) : title(first)}
          </span>}
          {!expanded && rows.length > 1 && <span className="shrink-0">+{rows.length - 1}</span>}
        </button>
        {(expanded || props.failed) && <button type="button" className="grid size-8 shrink-0 place-items-center rounded hover:bg-accent"
          aria-label={t('homeStatus.refresh')} onClick={props.onRefresh}><RefreshCw className="size-3.5" /></button>}
      </div>
      <div id={id} hidden={!expanded} className="max-h-[25dvh] overflow-y-auto">
        {expanded && rows.map(row => (
          <button key={row.key} type="button" className="flex min-h-9 w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => row.session ? props.onOpen(row.session) : props.onManage(row.reviewId)}>
            <span className="line-clamp-2 min-w-0 flex-1 break-words">
              <strong>{t(row.label)}</strong>
              {row.time && <> · <time dateTime={new Date(row.time).toISOString()}>{format(row.time)}</time></>}
              {' · '}{title(row)}
            </span>
            <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </div>
    </section>
  );
}
