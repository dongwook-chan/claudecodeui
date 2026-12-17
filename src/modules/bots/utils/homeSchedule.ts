import { botWallClock, nextCalendarRun } from '@common/botCalendar';
import type { BotTrigger } from '@/shared/types';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAILY = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];

function clock(hour: string, minute?: string, period?: string) {
  let h = Number(hour);
  const m = Number(minute ?? 0);
  if (period) {
    if (h < 1 || h > 12) return '';
    h = h % 12 + (/^(pm|오후)$/i.test(period) ? 12 : 0);
  } else if (!minute && h >= 1 && h <= 12) {
    return ''; // An unqualified "3" could mean morning or afternoon.
  }
  return h > 23 || m > 59 ? '' : String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

// A leading time can filter existing schedules. Count reminders as lookup
// targets only outside Korean delivery phrases and before English delivery verbs.
function isScheduleLookup(input: string) {
  if (/(예약|일정|스케줄|알림(?!\s*으로|을\s*통해))/.test(input)
    && /(?:보여|알려|찾아|확인해|조회해|나열해)\s*(?:줘요?|주세요|주십시오)?[.!。]*$/.test(input)) return true;
  if (!/^(?:please\s+)?(?:show|list|find|check|tell|look up)\b/i.test(input)) return false;
  const [lookup] = input.split(/\b(?:send|deliver|create|trigger|(?:and|then)\s+(?:post|issue|set))\b/i, 1);
  return /\b(?:schedules?|scheduled|automations?)\b/i.test(input) || /\breminders?\b/i.test(lookup);
}

/** BotAutomations intercepts only a leading schedule followed by a request.
 * Keep unclear times empty so the form requires a choice before saving. */
export function parseHomeSchedule(text: string, now: number, zone: string): BotTrigger | null {
  const input = text.trim().replace(/^please\s+/i, '');
  if (/[?？]$/.test(input) || (/(예약|알림)/.test(input) && /(방법|어떻게|가능한지|설명)/.test(input))) return null;
  const koRequest = /(?:줘|줘요|주세요|주십시오|해|해요|하세요|부탁해요?|알려|보내|알림|예약)[.!。]*$/;
  const enRequest = /^(?:please\s+)?(?:check|run|test|summari[sz]e|review|report|monitor|build|send|notify|remind|show|tell|list|find|read|update|prepare|write|generate|analy[sz]e|compare|post|ping|fetch|scan|verify|look|make|create|track|start|open|back up)\b/i;
  const base = { zone, proactive: false, minutes: 0 };
  const relative = input.match(/^(?:매\s*)?(\d+)\s*(분|시간)\s*(후에?|뒤에?|마다)\s+(.+)$/s);
  const duration = input.match(/^(in|every)\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\b,?\s+(.+)$/is);
  if (relative || duration) {
    const prompt = relative?.[4] ?? duration![4];
    if (isScheduleLookup(prompt) || !(relative ? koRequest.test(prompt) : enRequest.test(prompt))) return null;
    const count = Number(relative?.[1] ?? duration![2]);
    const minutes = count * (/^(시간|h)/i.test(relative?.[2] ?? duration![3]) ? 60 : 1);
    if (relative?.[3] === '마다' || duration?.[1].toLowerCase() === 'every') {
      return { ...base, kind: 'interval', minutes, prompt };
    }
    const at = now + minutes * 60000;
    return { ...base, kind: 'once', at: at <= 8640000000000000 ? at : undefined, prompt };
  }

  const ko = input.match(/^(오늘|내일|모레|매일|매주\s*[일월화수목금토]요일|(?:매주\s*)?평일(?:마다)?|매주|나중에|\d{4}-\d\d-\d\d)\s+/);
  const en = input.match(/^(today|tomorrow|daily|every (?:day|weekdays?|sunday|monday|tuesday|wednesday|thursday|friday|saturday|week)|later|\d{4}-\d\d-\d\d)\b,?\s+/i);
  const day = (ko?.[1] ?? en?.[1] ?? '').toLowerCase();
  const rest = input.slice(ko?.[0].length ?? en?.[0].length ?? 0);
  const krTime = rest.match(/^(오전|오후)?\s*(\d{1,2})(?:시(?:\s*(\d{1,2})분)?|:(\d\d))에?,?\s+/);
  const enTime = rest.match(/^(?:at\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?\b,?\s+/i);
  const vague = rest.match(/^(?:오전|오후|아침|저녁|밤|morning|evening|afternoon|at noon)에?,?\s+/i);
  const prefix = krTime ?? enTime ?? vague;
  if (!day && !prefix) return null;
  if (!day && enTime && !/^at |^\d{1,2}(?::\d\d|\s*(am|pm)\b)/i.test(rest)) return null;
  if (!prefix && /^(오늘|내일|모레)$/.test(day) && /^(날씨|일정|예약|스케줄)/.test(rest)) return null;
  const task = rest.slice(prefix?.[0].length ?? 0).trim();
  const prompt = task.replace(/^(?:or\s+\d{1,2}(?::\d\d)?\s*(?:am|pm)?|(?:UTC|GMT|[KEPCJ][SD]T)|[A-Za-z_]+\/[A-Za-z_]+)\s+/i, '');
  if (!prompt || isScheduleLookup(prompt) || !(koRequest.test(prompt) || enRequest.test(prompt))) return null;
  let time = krTime ? clock(krTime[2], krTime[3] ?? krTime[4], krTime[1])
    : enTime ? clock(enTime[1], enTime[2], enTime[3]) : '';
  if (prompt !== task || /^(또는|혹은|아니면|그리고|다시\s*오[전후])/.test(task)) time = '';

  if (/^(매|평일|daily|every)/.test(day)) {
    const weekday = day.endsWith('요일') ? '일월화수목금토'.indexOf(day.slice(-3, -2)) : DAYS.indexOf(day.slice(6));
    const days = /^(매일|daily|every day)$/.test(day) ? DAILY
      : /평일|weekday/.test(day) ? WEEKDAYS : weekday >= 0 ? [weekday] : [];
    return { ...base, kind: 'calendar', time, days, prompt };
  }
  const local = botWallClock(zone);
  const offset = day === '모레' ? 2 : /^(내일|tomorrow)$/.test(day) ? 1 : 0;
  const date = /^\d/.test(day) ? day : new Date(local.wall(now) + offset * 86400000).toISOString().slice(0, 10);
  const target = Date.parse(date + 'T' + time + ':00Z');
  const valid = Number.isFinite(target) && new Date(target).toISOString().startsWith(date) && !/^(나중에|later)$/.test(day);
  const at = valid ? local.instant(target) : NaN;
  return { ...base, kind: 'once', at: Number.isFinite(at) ? at : undefined, prompt };
}

/** Compute a preview using the same calendar rules and interval bounds as create(). */
export function nextHomeRun(draft: BotTrigger, now: number) {
  if (draft.kind === 'once') return draft.at && draft.at > now ? draft.at : null;
  if (draft.kind === 'interval') {
    const n = draft.minutes;
    return Number.isInteger(n) && n >= 5 && n <= 43200 ? now + n * 60000 : null;
  }
  if (draft.kind !== 'calendar' || !draft.days?.length || !draft.time) return null;
  try {
    return nextCalendarRun(JSON.stringify(draft), now);
  } catch {
    return null;
  }
}
