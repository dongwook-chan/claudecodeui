import assert from 'node:assert/strict';

import { test } from 'vitest';

import { nextHomeRun, parseHomeSchedule } from '@/modules/bots/utils/homeSchedule';

const now = Date.parse('2026-12-18T11:25:35+09:00');
const zone = 'Asia/Seoul';
function parse(text: string) {
  const draft = parseHomeSchedule(text, now, zone);
  assert.ok(draft, text);
  return draft;
}

test('one-offs respect the supplied zone, date, noon, midnight and elapsed minutes', () => {
  for (const [text, at, prompt] of [
    ['내일 오후 3시에 빌드 결과 확인해 줘', '2026-12-19T15:00', '빌드 결과 확인해 줘'],
    ['오늘 오후 12시 30분에 보고해 줘', '2026-12-18T12:30', '보고해 줘'],
    ['Tomorrow at 12 am check the tests', '2026-12-19T00:00', 'check the tests'],
    ['2026-12-31 23:59 run tests', '2026-12-31T23:59', 'run tests'],
    ['In 30 minutes check the tests', '2026-12-18T11:55:35', 'check the tests'],
    ['내일 오후 3시에 빌드 확인 알림 예약해 줘', '2026-12-19T15:00', '빌드 확인 알림 예약해 줘'],
    ['In 30 minutes create a reminder to check the tests', '2026-12-18T11:55:35', 'create a reminder to check the tests'],
    ['2시간 뒤에 결과 알려줘', '2026-12-18T13:25:35', '결과 알려줘'],
  ]) {
    const draft = parse(text);
    assert.equal(draft.kind, 'once');
    assert.equal(draft.prompt, prompt);
    assert.equal(nextHomeRun(draft, now), Date.parse(at + '+09:00'));
  }
  assert.equal(parseHomeSchedule('Tomorrow at 9 am check tests', now, 'America/New_York')?.at,
    Date.parse('2026-12-18T09:00:00-05:00'));
});

test('calendar previews skip elapsed days and missing wall times, intervals start at save', () => {
  const monday = parse('매주 월요일 오전 9시에 주간 보고서 요약해 줘');
  const weekday = parse('Every weekday at 9 am summarize the build');
  assert.deepEqual(monday.days, [1]);
  assert.deepEqual(weekday.days, [1, 2, 3, 4, 5]);
  assert.equal(weekday.prompt, 'summarize the build');
  for (const draft of [weekday, monday]) {
    assert.equal(draft.kind, 'calendar');
    assert.equal(draft.time, '09:00');
    assert.equal(nextHomeRun(draft, now), Date.parse('2026-12-21T09:00:00+09:00'));
  }
  const dst = Date.parse('2026-03-07T15:00:00-05:00');
  const daily = parseHomeSchedule('Every day at 2:30 am check tests', dst, 'America/New_York')!;
  assert.equal(nextHomeRun(daily, dst), Date.parse('2026-03-09T02:30:00-04:00'));
  for (const text of ['30분마다 상태 확인해 줘', 'Every 30 minutes check status']) {
    const draft = parse(text);
    assert.equal(draft.kind, 'interval');
    assert.equal(nextHomeRun(draft, now + 1000), now + 1000 + 30 * 60000);
  }
});

test.each([
  ['15분마다', '실패한 항목만 알림을 통해 알려주세요'],
  ['Every weekday at 8 am', 'check for outages and if any are found send me a reminder'],
  ['Every 10 minutes', 'check the queue and set a reminder if it is full'],
])('keeps delivery instructions in the task: %s %s', (when, prompt) => {
  assert.equal(parse(when + ' ' + prompt).prompt, prompt);
});

test.each(['내일 3시에 확인해 줘', '오늘 오전 9시에 확인해 줘', '매주 오전 9시에 보고해 줘',
  'Every Monday check tests', 'Tomorrow morning check the tests', 'Tomorrow at 3 or 4 pm check the build',
  'Today at 8 am check tests', '2026-02-30 15:00 run tests', 'Every 4 minutes check status',
  'Every day at 25:10 check the tests', '매일 오후에 빌드 확인해줘', 'Tomorrow check the tests', '내일 빌드 확인해 줘',
  'Tomorrow at 3 pm PST run tests',
])('keeps %s editable without proposing a valid time', text => {
  assert.equal(nextHomeRun(parse(text), now), null);
});

test.each(['Tell me about schedules', 'Every weekday at 9 am I check the build', 'In 30 minutes what happens?',
  '오늘 날씨 알려줘', '매일 오전 9시에 예약 설정하는 방법 알려줘', '매주 월요일 오전 9시에 무슨 예약이 있어?', '예약 방법 알려줘', '내일 오후 3시에 회의가 있어',
  '30분 뒤에 등록된 예약이 있는지 확인해 줘', 'In 30 minutes list my reminders',
  'Tomorrow at 3 pm check what is scheduled', '매주 월요일 오전 9시에 기존 예약 알려주세요',
  '매일 오전 9시에 등록된 알림을 확인해 줘', '매일 오전 9시에 기존 예약 목록을 알림으로 알려줘',
  'Every day at 9 am check if I set a reminder', 'Every 2 hours check my issue reminders',
  'Every 20 minutes check my reminders and send me the list',
  'check the tests', '/btw Every weekday at 9 am check the tests',
])('leaves ordinary conversation alone: %s', text => {
  assert.equal(parseHomeSchedule(text, now, zone), null);
});
