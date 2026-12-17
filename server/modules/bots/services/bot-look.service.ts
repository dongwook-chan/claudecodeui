import { randomUUID } from 'node:crypto';

import { getConnection, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError, cleanBotLookText as clean } from '@/shared/index.js';
import type { BotLookOptions, BotLookSignal as Signal } from '@/shared/index.js';

const day = 86400000;
const schedules = {
  '4h': [8, 12, 16, 20],
  '2h': [8, 10, 12, 14, 16, 18, 20],
  twice: [8, 13],
  morning: [8],
};
type Card = { title: string; why: string; ask: string; link: string | null };
type Entry = Card & { id: string; status: string; updatedAt: number };

function invalid(): never {
  throw new AppError('Check your Look Around settings.', { statusCode: 400, code: 'INVALID_LOOK' });
}

// A server-side connector belongs only to the explicitly configured CloudCLI user.
function connections(user: number) {
  const owner = String(user) === process.env.CLOUDCLI_LOOK_USER_ID;
  return {
    slack: owner && !!process.env.CLOUDCLI_LOOK_SLACK_TOKEN,
    linear: owner && !!process.env.CLOUDCLI_LOOK_LINEAR_KEY,
  };
}

function settings(user: number, input: Record<string, unknown>): BotLookOptions {
  const { sessions = false, github = '', slack = false, linear = false } = input;
  if (typeof sessions !== 'boolean' || typeof github !== 'string' || typeof slack !== 'boolean' ||
    typeof linear !== 'boolean') invalid();
  if (slack || linear) {
    const available = connections(user);
    if ((slack && !available.slack) || (linear && !available.linear)) invalid();
  }
  if (github && (!/^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}(?:#[1-9]\d{0,8})?$/i.test(github) || github.includes('..') || github.split('#')[0].endsWith('/.'))) invalid();
  return { sessions, ...(github && { github }), ...(slack && { slack }), ...(linear && { linear }) };
}

function hours(value: unknown) {
  if (typeof value !== 'string' || !Object.hasOwn(schedules, value)) invalid();
  return schedules[value as keyof typeof schedules];
}

function options(id: string): BotLookOptions {
  const row = getConnection().prepare('SELECT options FROM bot_look_options WHERE rule_id = ?').get(id) as
    { options: string } | undefined;
  return row ? JSON.parse(row.options) : { sessions: false };
}

async function gather(user: number, bot: string, rule: string, projectIds: string[], now: number) {
  const config = options(rule);
  const sources: Signal[] = [];
  if (config.sessions) {
    const db = getConnection();
    const workers = db.prepare('SELECT worker_session AS id FROM bot_automations WHERE bot_id = ? AND worker_session IS NOT NULL')
      .all(bot) as { id: string }[];
    const paths = new Set(projectIds.map((id) => projectsDb.getProjectById(id)).filter((row) => row && !row.isArchived)
      .map((row) => row!.project_path));
    const rows = workers.slice(0, 20).flatMap(({ id }) => sessionsDb.getSessionById(id) ?? []);
    for (const cwd of paths) {
      if (rows.length >= 100) break;
      rows.push(...sessionsDb.getSessionsByProjectPathPage(cwd, 10, 0));
    }
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.isArchived || seen.has(row.session_id) || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.session_id)) continue;
      seen.add(row.session_id);
      const raw = row.updated_at || row.created_at;
      const updated = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
      const age = Math.floor((now - updated) / 3600000);
      if (!Number.isFinite(age) || age < 0 || age >= 168) continue;
      const run = chatRunRegistry.getRun(row.session_id);
      const status = run?.status === 'running' ? 'running' : run?.events.some((e) => e.kind === 'error')
        ? 'recent error' : age >= 24 ? 'idle over a day, completion unknown' : 'recent';
      sources.push({ label: `${row.provider} · ${clean(row.custom_name) || 'session'} · ${age}h · ${status}`,
        link: '/session/' + row.session_id });
      if (sources.length >= 20) break;
    }
  }
  // Local rules never load the HTTP readers or consult connector credentials.
  if (!config.github && !config.slack && !config.linear) return { sources, errors: [] };
  const { readExternalSignals } = await import('./bot-look-external.service.js');
  const available = config.slack || config.linear ? connections(user) : { slack: false, linear: false };
  const external = await readExternalSignals(config, available);
  return { sources: sources.concat(external.sources), errors: external.errors };
}

function entries(bot: string, now: number) {
  return getConnection().prepare(`SELECT id, title, why, ask, link, status, updated_at AS updatedAt
    FROM bot_suggestions WHERE bot_id = ? AND updated_at > ? ORDER BY updated_at DESC, rowid ASC`)
    .all(bot, now - 30 * day) as Entry[];
}

function history(bot: string, now: number) {
  const rows = entries(bot, now);
  return Object.fromEntries(['open', 'started', 'dismissed'].map((state, i) => [state,
    rows.filter((row) => row.status === state && now - row.updatedAt < [3, 14, 30][i] * day)
      .slice(0, 30).map((row) => row.title)]));
}

function pending(bot: string, now = Date.now()) {
  return entries(bot, now).filter((row) => row.status === 'open' && now - row.updatedAt < 3 * day);
}

function resolve(bot: string, id: string, action: string) {
  if (!['start', 'dismiss'].includes(action)) invalid();
  const now = Date.now();
  const result = getConnection().prepare(`UPDATE bot_suggestions SET status = ?, updated_at = ?
    WHERE id = ? AND bot_id = ? AND status = 'open' AND updated_at > ?`)
    .run(action === 'start' ? 'started' : 'dismissed', now, id, bot, now - 3 * day);
  if (!result.changes) throw new AppError('Suggestion unavailable.', { statusCode: 404, code: 'SUGGESTION_MISSING' });
}

function parse(answer: string, sources: Signal[]): Card[] {
  const raw = answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
  if (!raw || raw === 'NO_UPDATE') return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    throw new Error('Invalid suggestion response');
  }
  if (!Array.isArray(parsed)) throw new Error('Expected a list of suggestions');
  const cards: Card[] = [];
  for (const item of parsed.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue;
    const title = clean(item.title, 80);
    const why = clean(item.why, 400);
    const ask = clean(item.ask, 2000);
    const link = Number.isInteger(item.source) ? sources[item.source]?.link ?? null : null;
    if (title && why && ask && !ask.startsWith('/') && !/https?:\/\//i.test(title + why + ask)) cards.push({ title, why, ask, link });
  }
  return cards;
}

function publish(bot: string, cards: Card[], now: number) {
  const db = getConnection();
  db.prepare('DELETE FROM bot_suggestions WHERE bot_id = ? AND updated_at < ?').run(bot, now - 30 * day);
  const rows = entries(bot, now);
  let added = 0;
  for (const card of cards) {
    const key = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    if (rows.some((row) => (key(row.title) === key(card.title) || (card.link && card.link === row.link)) &&
      now - row.updatedAt < (row.status === 'open' ? 3 : row.status === 'started' ? 14 : 30) * day)) continue;
    const id = randomUUID();
    db.prepare(`INSERT INTO bot_suggestions(id, bot_id, title, why, ask, link, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`).run(id, bot, card.title, card.why, card.ask, card.link, now);
    rows.push({ id, ...card, status: 'open', updatedAt: now });
    added++;
  }
  return added;
}

/** The bot dispatcher uses Look Around to collect read-only observations and manage suggestion decisions. */
export const botLook = { settings, hours, options, connections, gather, history, pending, resolve, parse, publish };
