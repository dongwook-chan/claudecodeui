import { cleanBotLookText as clean } from '@/shared/index.js';
import type { BotLookOptions, BotLookSignal as Signal } from '@/shared/index.js';

async function request(url: string, init: RequestInit = {}) {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Source unavailable');
  return response.json();
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid source response');
  return value as Record<string, unknown>;
}

async function requestRecord(url: string, init?: RequestInit) {
  return record(await request(url, init));
}

async function githubSignals(repo: string): Promise<Signal[]> {
  // Public repository only. Do not inherit the server's personal GitHub CLI login.
  const base = 'https://api.github.com/repos/' + repo;
  const issues = await request(base + '/issues?state=open&sort=updated&per_page=20');
  if (!Array.isArray(issues)) throw new Error('GitHub unavailable');
  const result: Signal[] = [];
  for (const item of issues) {
    if (!Number.isSafeInteger(item.number)) continue;
    const type = item.pull_request ? 'pull' : 'issues';
    result.push({ label: `${repo} ${type} #${item.number} ${clean(item.title)} · ${item.comments} comments · ${item.updated_at}`,
      link: `https://github.com/${repo}/${type}/${item.number}` });
  }
  return result;
}

async function githubChecks(repo: string): Promise<Signal[]> {
  const payload = await requestRecord('https://api.github.com/repos/' + repo + '/actions/runs?per_page=15');
  if (!Array.isArray(payload.workflow_runs)) throw new Error('Checks unavailable');
  return payload.workflow_runs.filter((run: { conclusion: string }) => run.conclusion === 'failure')
    .slice(0, 5).map((run: { id: number; name: string; head_branch: string; created_at: string }) => ({
      label: `Failed CI · ${clean(run.name)} · ${clean(run.head_branch)} · ${run.created_at}`,
      link: 'https://github.com/' + repo + '/actions/runs/' + Number(run.id),
    }));
}

async function pullSignals(repo: string, number: string): Promise<Signal[]> {
  const base = 'https://api.github.com/repos/' + repo + '/pulls/' + number;
  const pr = await requestRecord(base);
  if (pr.number !== Number(number)) throw new Error('Pull request unavailable');
  const link = 'https://github.com/' + repo + '/pull/' + number;
  const result = [{
    label: `${repo} #${number} · ${clean(pr.title)} · ${pr.merged ? 'merged' : pr.state} · draft ${!!pr.draft} · ` +
      `${Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers.length : 0} pending reviewers · ${pr.review_comments} review comments · ` +
      `${pr.comments} comments · updated ${pr.updated_at}`,
    link,
  }];
  if (pr.state !== 'open') return result;
  const reviews = await request(base + '/reviews?per_page=30');
  if (Array.isArray(reviews) && reviews.length) {
    result[0].label += ' · recent reviews ' + reviews.slice(-5)
      .map((review) => clean(review.state, 24) + ' ' + review.submitted_at).join(', ');
  }
  return result;
}

async function slackSignals(): Promise<Signal[]> {
  const result = await requestRecord('https://slack.com/api/search.messages?query=mentions%3Ame%20after%3A' +
    new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10) + '&sort=timestamp&count=10',
  { headers: { Authorization: 'Bearer ' + process.env.CLOUDCLI_LOOK_SLACK_TOKEN } });
  const matches = record(result.messages).matches;
  if (result.ok !== true || !Array.isArray(matches)) throw new Error('Slack unavailable');
  return matches.map((row: { text: string; permalink: string }) => ({
    label: 'Slack mention · ' + clean(row.text),
    link: /^https:\/\/[\w-]+\.slack\.com\/archives\/\w+\/p\d+/.test(row.permalink) ? row.permalink.split('?')[0] : undefined,
  }));
}

async function linearSignals(): Promise<Signal[]> {
  const result = await requestRecord('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: process.env.CLOUDCLI_LOOK_LINEAR_KEY! },
    body: JSON.stringify({ query: '{ viewer { assignedIssues(first: 15, filter: { state: { type: { nin: ["completed", "canceled"] } } }) { nodes { identifier title state { name } dueDate url } } } }' }),
  });
  const rows = record(record(record(result.data).viewer).assignedIssues).nodes;
  if (!Array.isArray(rows) || (Array.isArray(result.errors) && result.errors.length)) throw new Error('Linear unavailable');
  return rows.map((row: { identifier: string; title: string; state: { name: string }; dueDate: string; url: string }) => ({
    label: `Linear ${clean(row.identifier)} · ${clean(row.title)} · ${clean(row.state.name)} · due ${row.dueDate ?? 'unset'}`,
    link: /^https:\/\/linear\.app\/[\w-]+\/issue\//.test(row.url) ? row.url.split('?')[0] : undefined,
  }));
}

/** Look Around loads these fixed readers only for rules with explicitly configured external sources. */
export async function readExternalSignals(config: BotLookOptions, available: { slack: boolean; linear: boolean }) {
  const sources: Signal[] = [];
  const errors: string[] = [];
  const tasks: Array<[string, () => Promise<Signal[]>]> = [];
  if (config.github) {
    const [repo, number] = config.github.split('#');
    tasks.push(['GitHub', () => number ? pullSignals(repo, number) : githubSignals(repo)],
      ['GitHub CI', () => githubChecks(repo)]);
  }
  if (config.slack) tasks.push(['Slack', async () => available.slack ? slackSignals() : Promise.reject()]);
  if (config.linear) tasks.push(['Linear', async () => available.linear ? linearSignals() : Promise.reject()]);
  const results = await Promise.allSettled(tasks.map(([, read]) => read()));
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') sources.push(...result.value);
    else errors.push(tasks[i][0]);
  });
  return { sources, errors };
}
