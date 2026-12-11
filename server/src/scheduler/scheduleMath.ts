export interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ymd: string;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function normalizeDailySendTime(raw: string): string {
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    throw new Error('Daily send time must be in HH:MM 24-hour format.');
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error('Daily send time hour must be 00-23 and minute 00-59.');
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function getLocalDateParts(
  date: Date,
  timeZone: string
): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const second = Number(map.second);

  const ymd = `${String(year).padStart(4, '0')}-${String(month).padStart(
    2,
    '0'
  )}-${String(day).padStart(2, '0')}`;

  return { year, month, day, hour, minute, second, ymd };
}

export function addCalendarDays(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Converts a local calendar date (YYYY-MM-DD) + HH:MM in `timeZone` to a UTC ISO timestamp.
 */
export function localDateTimeToUtcIso(
  ymd: string,
  dailySendTime: string,
  timeZone: string
): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const [hh, mm] = normalizeDailySendTime(dailySendTime).split(':').map(Number);

  const targetAsUtcMs = Date.UTC(y, m - 1, d, hh, mm, 0);
  let candidateMs = targetAsUtcMs;

  for (let i = 0; i < 3; i += 1) {
    const local = getLocalDateParts(new Date(candidateMs), timeZone);
    const localAsUtcMs = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second
    );
    const diffMs = targetAsUtcMs - localAsUtcMs;
    if (diffMs === 0) break;
    candidateMs += diffMs;
  }

  return new Date(candidateMs).toISOString();
}

export function computeInitialScheduleIso(
  dailySendTime: string,
  timeZone: string,
  sendFirstImmediately: boolean,
  now: Date = new Date()
): string {
  if (sendFirstImmediately) {
    return now.toISOString();
  }

  const todayYmd = getLocalDateParts(now, timeZone).ymd;
  const todaySlotIso = localDateTimeToUtcIso(todayYmd, dailySendTime, timeZone);

  if (Date.parse(todaySlotIso) > now.getTime() + 5000) {
    return todaySlotIso;
  }

  const tomorrowYmd = addCalendarDays(todayYmd, 1);
  return localDateTimeToUtcIso(tomorrowYmd, dailySendTime, timeZone);
}

/**
 * Computes the next daily delivery timestamp after delivering a day's lesson.
 * Critically: if Day D is overridden and sent manually today, the next waiting day
 * is anchored to tomorrow's slot (sentYmd + 1 day) instead of leaving a 2-day gap.
 */
export function computeNextDaySlotIso(
  dailySendTime: string,
  timeZone: string,
  deliveredAt: Date = new Date()
): string {
  const sentYmd = getLocalDateParts(deliveredAt, timeZone).ymd;
  const nextYmd = addCalendarDays(sentYmd, 1);
  return localDateTimeToUtcIso(nextYmd, dailySendTime, timeZone);
}

export function computeRetryAtIso(
  retryCount: number,
  retryAfterSeconds: number | null,
  now: Date = new Date()
): string {
  if (retryAfterSeconds && retryAfterSeconds > 0) {
    return new Date(now.getTime() + (retryAfterSeconds + 2) * 1000).toISOString();
  }
  const backoffSeconds = [60, 300, 900, 3600];
  const waitSec =
    backoffSeconds[Math.min(Math.max(0, retryCount), backoffSeconds.length - 1)];
  return new Date(now.getTime() + waitSec * 1000).toISOString();
}
