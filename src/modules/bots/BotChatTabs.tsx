import { useEffect, useState } from 'react';
import { Home, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { BotAutomations } from '@/modules/bots/BotAutomations';
import { BotModelPicker } from '@/modules/bots/BotModelPicker';
import { useBotCatalog } from '@/modules/bots/context/useBotCatalog';
import { HandoffDialog } from '@/modules/bots/modals/HandoffDialog';
import { HomeAgentDialog } from '@/modules/bots/modals/HomeAgentDialog';
import { api, readApiJson } from '@/shared/api';
import { useBusySessionIdSet, useQueuedSessionIdSet } from '@/shared/context/SessionProtectionContext';
import { BOT_AGENTS, DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import type { BotChat, BotModelChoice, BotSummary, LLMProvider, Project, ProjectSession } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle, Input, LLMProviderLogo } from '@/shared/ui';

type Props = {
  project: Project;
  session: ProjectSession;
  onOpen: (id: string) => void;
  onRefresh: () => void;
};

/** WorkspaceMain shows this tab strip only inside a registered bot's chat workspace. */
export function BotChatTabs(props: Props) {
  const { bots } = useBotCatalog();
  const bot = bots?.find((item) => item.homePath === props.project.fullPath);
  return bot ? <ChatStrip key={bot.id} {...props} bot={bot} /> : null;
}

function ChatStrip({ bot, session, onOpen, onRefresh }: Props & { bot: BotSummary }) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots' });
  const activeSessions = useBusySessionIdSet();
  const queuedSessions = useQueuedSessionIdSet();
  // The bot can have more sessions than the first project page.
  const [chats, setChats] = useState<BotChat[]>([]);
  // Keep the previous Home next to the new one, even in a long row of identical titles.
  const [previous, setPrevious] = useState(() => sessionStorage.getItem('bot-previous:' + bot.id));
  // Opening a dialog starts a new draft. Cancelling it never allocates a session.
  const [draft, setDraft] = useState<{ title: string; provider: LLMProvider; choice?: BotModelChoice } | null>(null);
  // Prevent double submission while the server creates the side chat.
  const [busy, setBusy] = useState(false);
  // Keep a failed submission in the dialog for correction.
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void api.bots.chats(bot.id).then((response) => readApiJson<{ data: BotChat[] }>(response))
      .then(({ data }) => {
        if (!active) return;
        setError('');
        setChats(data.sort((a, b) => Number(b.home) - Number(a.home) ||
          Number(b.sessionId === previous) - Number(a.sessionId === previous)));
        if (data.some((chat) => chat.sessionId === session.id)) {
          sessionStorage.setItem('bot-chat:' + bot.id, session.id);
        }
      }).catch(() => { if (active) setError(t('failed')); });
    return () => { active = false; };
  }, [bot.id, bot.sessionId, session.id, session.summary, previous, t]);

  async function create() {
    if (busy || !draft?.title.trim()) return;
    setBusy(true);
    setError('');
    try {
      const response = await api.bots.startSideChat(bot.id, draft.provider, draft.title.trim(), draft.choice);
      const { data } = await readApiJson<{ data: { sessionId: string } }>(response);
      setDraft(null);
      onOpen(data.sessionId);
      onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <nav aria-label={t('chats', { name: bot.name })} className="flex min-w-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1">
      <div className="flex min-w-0 max-w-[calc(100%-9rem)] items-center gap-1 overflow-x-auto">
        {chats.map((chat) => {
          const label = chat.home ? t('home') : chat.sessionId === previous
            ? t('previousHome') + ' · ' + BOT_AGENTS[chat.provider] + ' · ' + chat.title : chat.title;
          return (
            <button key={chat.sessionId} type="button" onClick={() => onOpen(chat.sessionId)}
              aria-current={chat.sessionId === session.id ? 'page' : undefined}
              ref={(node) => {
                if (node && chat.sessionId === session.id) node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
              }}
              className="flex h-8 max-w-48 shrink-0 items-center gap-2 rounded-md px-3 text-xs text-muted-foreground hover:bg-muted aria-[current=page]:bg-accent aria-[current=page]:text-foreground"
              aria-label={label} title={label}>
              {chat.home ? <Home className="size-3.5" /> : <LLMProviderLogo provider={chat.provider} className="size-3.5 shrink-0" />}
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </div>
      <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label={t('side')} title={t('side')}
        onClick={() => { setError(''); setDraft({ title: '', provider: bot.provider }); }}><Plus /></Button>
      {session.id === bot.sessionId && (
        <HomeAgentDialog key={session.id} bot={bot} onChanged={id => {
          sessionStorage.setItem('bot-previous:' + bot.id, session.id);
          sessionStorage.setItem('bot-chat:' + bot.id, id);
          setPrevious(session.id);
          onOpen(id);
          onRefresh();
        }} />
      )}
      <HandoffDialog key={'handoff:' + session.id} bot={bot} />
      <BotAutomations key={session.id + '/' + bot.sessionId} bot={bot} home={session.id === bot.sessionId} onOpen={onOpen}
        activeSessions={activeSessions} queuedSessions={queuedSessions} />
      {error && !draft && <span role="alert" className="text-xs text-destructive">{error}</span>}
      <Dialog open={!!draft} onOpenChange={(open) => { if (!open && !busy) { setDraft(null); setError(''); } }}>
        {draft && (
          <DialogContent aria-labelledby="side-chat-title" className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto p-5">
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void create(); }}>
              <DialogTitle id="side-chat-title" className="not-sr-only text-lg font-semibold">{t('side')}</DialogTitle>
              <p className="text-sm text-muted-foreground">{t('sideHint', { name: bot.name })}</p>
              <label className="block space-y-1 text-sm font-medium">
                <span>{t('topic')}</span>
                <Input autoFocus required maxLength={128} value={draft.title}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
              </label>
              <label className="block space-y-1 text-sm font-medium">
                <span>{t('agent')}</span>
                <select className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm" value={draft.provider}
                  onChange={(event) => setDraft({ ...draft, provider: event.target.value as LLMProvider, choice: undefined })}>
                  {Object.entries(BOT_AGENTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              <BotModelPicker key={draft.provider} provider={draft.provider}
                model={draft.choice?.model ?? (draft.provider === bot.provider ? bot.model : '')}
                effort={draft.choice?.effort ?? (draft.provider === bot.provider ? bot.effort : DEFAULT_EFFORT_VALUE)}
                onChange={(choice) => setDraft({ ...draft, choice })} />
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" disabled={busy} onClick={() => { setError(''); setDraft(null); }}>{t('cancel')}</Button>
                <Button type="submit" disabled={busy || !draft.title.trim()}>{t('startSide')}</Button>
              </div>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </nav>
  );
}
