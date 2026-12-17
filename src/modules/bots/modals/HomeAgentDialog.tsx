import { useEffect, useRef, useState } from 'react';
import { ArrowRightLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { BotModelPicker } from '@/modules/bots/BotModelPicker';
import { useBotCatalog } from '@/modules/bots/context/useBotCatalog';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { BOT_AGENTS, DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import type { BotModelChoice, BotSummary, LLMProvider } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';

type Target = BotModelChoice & { provider: LLMProvider };
type Review = Target & {
  sessionId: string; name: string; revision: string; enabled: number; requiresSideQuestions: boolean;
};

type Props = {
  bot: BotSummary;
  onChanged: (sessionId: string) => void;
};

/** BotChatTabs mounts this only on the current Home, keyed by its session. */
export function HomeAgentDialog({ bot, onChanged }: Props) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots' });
  const { setBots, refreshBots } = useBotCatalog();
  // Opening fetches the actual session selection, which may differ from new chat defaults.
  const [open, setOpen] = useState(false);
  // Freeze the reviewed server version until the user closes the dialog.
  const [review, setReview] = useState<Review>();
  // Edits and confirmation belong together so any edit invalidates consent.
  const [draft, setDraft] = useState<{ target: Target; confirmed: boolean }>();
  // Keep the dialog open while the server commits or rejects the change.
  const [busy, setBusy] = useState(false);
  // Synchronous guard for two clicks in the same render.
  const saving = useRef(false);
  // Display conflicts without silently switching to an unreviewed Home.
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    let active = true;
    void api.bots.homeAgent(bot.id).then(response => readApiJson<{ data: Review }>(response))
      .then(({ data }) => {
        if (!active) return;
        if (data.sessionId !== bot.sessionId) {
          setError('agentChanged');
          void refreshBots();
          return;
        }
        setReview(data);
        setDraft({ target: data, confirmed: false });
      }).catch(() => { if (active) setError('failed'); });
    return () => { active = false; };
  }, [open, bot.id, bot.sessionId, refreshBots]);

  function describe(target: Target) {
    return [BOT_AGENTS[target.provider], target.model || t('agentDefault'),
      target.effort === DEFAULT_EFFORT_VALUE ? t('default') : target.effort].join(' · ');
  }

  function edit(target: Target) {
    setDraft({ target, confirmed: false });
    setError('');
  }

  const target = draft?.target;
  const changed = review && target && (review.provider !== target.provider ||
    review.model !== target.model || review.effort !== target.effort);

  async function apply() {
    if (saving.current || !review || !target || !changed || !draft?.confirmed) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await api.bots.switchAgent(bot.id, {
        sessionId: review.sessionId, revision: review.revision, confirmed: true,
        provider: target.provider, model: target.model, effort: target.effort,
      });
      const { data } = await readApiJson<{ data: BotSummary }>(response);
      if (!data.sessionId) throw new Error();
      setBots(rows => rows?.map(row => row.id === data.id ? data : row) ?? null);
      setOpen(false);
      onChanged(data.sessionId);
    } catch (cause) {
      const code = cause instanceof ApiRequestError ? cause.code : '';
      setError(code === 'BOT_HOME_BUSY' ? 'agentBusy' : code === 'INVALID_BOT_MODEL' ? 'unavailableModel' : 'agentChanged');
      setDraft({ target, confirmed: false });
      void refreshBots();
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label={t('switchAgent')}
        title={t('switchAgent')} onClick={() => { setReview(undefined); setDraft(undefined); setError(''); setOpen(true); }}>
        <ArrowRightLeft />
      </Button>
      <Dialog open={open} onOpenChange={show => { if (!saving.current) setOpen(show); }}>
        <DialogContent aria-labelledby="home-agent-title"
          className="grid max-h-[90dvh] w-[calc(100%-2rem)] max-w-md gap-4 overflow-y-auto p-5 text-sm">
          <DialogTitle id="home-agent-title" className="not-sr-only min-w-0 break-words pr-6 text-lg font-semibold">
            {t('switchAgent')} · {review?.name ?? bot.name}
          </DialogTitle>
          {review && target && (
            <fieldset disabled={busy} className="min-w-0 space-y-3">
              <label className="block space-y-1 font-medium">
                <span>{t('agent')}</span>
                <select value={target.provider} className="h-9 w-full rounded-md border border-input bg-background px-2"
                  onChange={event => {
                    const provider = event.target.value as LLMProvider;
                    edit(provider === review.provider ? review : { provider, model: '', effort: DEFAULT_EFFORT_VALUE });
                  }}>
                  {Object.entries(BOT_AGENTS).map(([id, name]) => (
                    <option key={id} value={id} disabled={review.requiresSideQuestions && !['claude', 'codex'].includes(id)}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {review.requiresSideQuestions && <p className="text-xs text-muted-foreground">{t('agentLimit')}</p>}
              <BotModelPicker key={target.provider} {...target} onChange={choice => edit({ ...choice, provider: target.provider })} />
              <div className="space-y-2 break-words rounded-md bg-muted p-3">
                <p><strong>{t('currentHome')}</strong> · {describe(review)}</p>
                <p><strong>{t('newHome')}</strong> · {describe(target)}</p>
              </div>
              <p>{t('agentHistory')}</p>
              <p>{t('agentSchedules', { total: review.enabled })}</p>
              <label className="flex items-start gap-2 font-medium">
                <input className="mt-1 shrink-0" type="checkbox" disabled={!changed} checked={draft.confirmed}
                  onChange={event => setDraft({ target, confirmed: event.target.checked })} />
                {t('agentConsent')}
              </label>
            </fieldset>
          )}
          {!review && !error && <p role="status">{t('homeStatus.loading')}</p>}
          {error && <p role="alert" className="text-destructive">{t(error)}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t('cancel')}</Button>
            <Button disabled={busy || !changed || !draft?.confirmed} onClick={() => void apply()}>{t('startHome')}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
