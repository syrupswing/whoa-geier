import { CalendarEvent, RepeatRule, TaskCompletion } from '../services/google-calendar.service';

/** Amber for tasks everywhere on the calendar: item tints and edges, and the count badges. */
export const TASK_COLOR = '#F2A900';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function parseIso(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function toIsoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Whole calendar days from a to b (calendar arithmetic, so a DST change doesn't skew it). */
function daysBetween(a: Date, b: Date): number {
  return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / MS_PER_DAY);
}

/** The local start of an item's first day. */
function firstDay(event: CalendarEvent): Date {
  return event.start.dateTime ? startOfDay(new Date(event.start.dateTime)) : parseIso(event.start.date!);
}

/** The local day an item's last moment falls on (an all-day end date is exclusive, so it's the day before). */
function lastDay(event: CalendarEvent): Date {
  if (event.end.dateTime) return startOfDay(new Date(event.end.dateTime));
  const end = parseIso(event.end.date ?? event.start.date!);
  end.setDate(end.getDate() - 1);
  const start = firstDay(event);
  return end < start ? start : end;
}

/**
 * Whether a series that first starts on `seriesStart` has an occurrence starting on `day`.
 * A weekly repeat keeps the start date's weekday and a monthly one its day of the month
 * (skipping months that lack that day, as Google Calendar does).
 */
export function occurrenceStartsOn(seriesStart: Date, rule: RepeatRule, day: Date): boolean {
  const diff = daysBetween(seriesStart, day);
  if (diff < 0) return false;
  const interval = Math.max(1, Math.floor(rule.interval) || 1);
  switch (rule.unit) {
    case 'day':
      return diff % interval === 0;
    case 'week':
      return diff % (7 * interval) === 0;
    case 'month': {
      const months = (day.getFullYear() - seriesStart.getFullYear()) * 12 + (day.getMonth() - seriesStart.getMonth());
      return months % interval === 0 && day.getDate() === seriesStart.getDate();
    }
  }
}

function shiftDays(event: CalendarEvent, days: number): Pick<CalendarEvent, 'start' | 'end'> {
  const shift = (value: { dateTime?: string; date?: string }) => {
    if (value.dateTime) {
      const d = new Date(value.dateTime);
      d.setDate(d.getDate() + days);   // local setDate keeps the wall-clock time across a DST change
      return { dateTime: d.toISOString() };
    }
    const d = parseIso(value.date!);
    d.setDate(d.getDate() + days);
    return { date: toIsoDate(d) };
  };
  return { start: shift(event.start), end: shift(event.end) };
}

/** The occurrence of a repeating task that was completed most recently (by the day it falls on), or null if none has been. */
function lastCompletedKey(task: CalendarEvent): string | null {
  // Keys are ISO dates, so they sort by day.
  return Object.keys(task.completions ?? {}).sort().pop() ?? null;
}

/**
 * The occurrence of a repeating task that is next to do: the one a rolling task is due on, otherwise the
 * first from today on that hasn't been completed (a snoozed one still counts, it's just hidden while it sleeps).
 */
function nextOpenKey(task: CalendarEvent, now: Date): string | null {
  if (!task.start.dateTime && taskRepeatMode(task) === 'rolling') return toIsoDate(rollingDueDay(task));
  const seriesStart = firstDay(task);
  const today = startOfDay(now);
  for (let i = 0; i <= 366 * 3; i++) {
    const candidate = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
    if (!occurrenceStartsOn(seriesStart, task.repeat!, candidate)) continue;
    const key = toIsoDate(candidate);
    if (!task.completions?.[key]) return key;
  }
  return null;
}

/**
 * Replaces each repeating item with the occurrence (if any) that overlaps the given day, dated to
 * that day so the rest of the calendar code can treat it like any one-off item. Non-repeating
 * items pass through untouched. A repeating task is the exception to "every day it repeats": only its
 * last completed occurrence and its next one to do appear, so a daily task doesn't fill the calendar
 * with every past and future day.
 */
export function expandRecurringForDay(events: CalendarEvent[], dayStart: Date, dayEnd: Date, now: Date = new Date()): CalendarEvent[] {
  const day = startOfDay(dayStart);
  const out: CalendarEvent[] = [];
  for (const event of events) {
    if (!event.repeat) {
      out.push(event);
      continue;
    }
    const seriesStart = firstDay(event);
    const span = daysBetween(seriesStart, lastDay(event));
    // An occurrence that started up to `span` days ago can still be running today.
    for (let back = 0; back <= span; back++) {
      const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate() - back);
      if (occurrenceStartsOn(seriesStart, event.repeat, candidate)) {
        const key = toIsoDate(candidate);
        if (event.kind === 'task' && key !== lastCompletedKey(event) && key !== nextOpenKey(event, now)) break;
        out.push({ ...event, ...shiftDays(event, daysBetween(seriesStart, candidate)), occurrenceDate: key });
        break;
      }
    }
  }
  return out;
}

/**
 * The day an item is next on the calendar from `from` on: a repeating item's next occurrence
 * (its first one if the series hasn't started; for a repeating task, the one still to do), a one-off item's own first day. Null when a
 * repeating item has no occurrence in the next few years.
 */
export function nextOccurrenceOnOrAfter(event: CalendarEvent, from: Date): Date | null {
  const seriesStart = firstDay(event);
  if (!event.repeat) return seriesStart;
  const day = startOfDay(from);
  if (event.kind === 'task') {
    // A repeating task's next day is the one the calendar shows it on: for a rolling task that's one
    // interval after its last completion (so finishing early moves it), not the original cadence.
    const key = nextOpenKey(event, from);
    if (!key) return null;
    const due = parseIso(key);
    return due < day ? day : due;   // an overdue one is carried onto today
  }
  for (let i = 0; i <= 366 * 3; i++) {
    const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate() + i);
    if (occurrenceStartsOn(seriesStart, event.repeat, candidate)) return candidate;
  }
  return null;
}

/** The key a task's completion is stored under: the date its occurrence starts on. */
export function occurrenceKey(event: CalendarEvent): string {
  return event.occurrenceDate ?? toIsoDate(firstDay(event));
}

/** When a snoozed task occurrence returns to the calendar, or null if it isn't snoozed. */
export function snoozedUntilFor(event: CalendarEvent): Date | null {
  const iso = event.snoozes?.[occurrenceKey(event)];
  return iso ? new Date(iso) : null;
}

/** Whether this occurrence is snoozed right now (and so hidden from the calendar). */
export function isSnoozedOccurrence(event: CalendarEvent, now: Date = new Date()): boolean {
  const until = snoozedUntilFor(event);
  return !!until && until > now;
}

export function completionFor(event: CalendarEvent): TaskCompletion | null {
  return event.completions?.[occurrenceKey(event)] ?? null;
}

export interface TaskChecklistRow {
  /** The task occurrence (dated to the day it falls on). */
  event: CalendarEvent;
  done: boolean;
  /** Whole days since the occurrence's day, for a task carried over from an earlier day; otherwise 0. */
  daysOverdue: number;
}

/** The occurrence of a (single-day) task that falls on `day`, if any. */
function taskOccurrenceOn(task: CalendarEvent, day: Date, now: Date): CalendarEvent | null {
  const occurrence = expandRecurringForDay([task], day, day, now)[0];
  return occurrence && toIsoDate(firstDay(occurrence)) === toIsoDate(day) ? occurrence : null;
}

/**
 * How a repeating task treats a missed occurrence. Only all-day tasks can be 'rolling' (keep it
 * until it's done, then repeat one interval after it was completed); everything else follows its
 * fixed schedule and a missed occurrence is dropped.
 */
export function taskRepeatMode(task: CalendarEvent): 'schedule' | 'rolling' {
  if (!task.repeat || task.start.dateTime) return 'schedule';
  return task.repeat.mode ?? 'rolling';
}

/** Whether a missed occurrence of this fixed-schedule task (all-day or timed) carries forward until it's done. */
function carriesOver(task: CalendarEvent): boolean {
  return !!task.repeat && taskRepeatMode(task) === 'schedule' && !!task.repeat.carryOver;
}

/** The most recent occurrence of a repeating task that falls before `day`, within about one interval back. */
function previousOccurrence(task: CalendarEvent, day: Date): CalendarEvent | null {
  const rule = task.repeat!;
  const seriesStart = firstDay(task);
  const interval = Math.max(1, Math.floor(rule.interval) || 1);
  // A monthly repeat can skip a month that lacks its day, so allow an extra month of slack.
  const limit = { day: 1, week: 7, month: 31 }[rule.unit] * interval + 31;
  for (let back = 1; back <= limit; back++) {
    const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate() - back);
    if (occurrenceStartsOn(seriesStart, rule, candidate)) return occurrenceOn(task, candidate);
  }
  return null;
}

/** A day plus one repeat interval (a month-end clamps to the shorter month's last day). */
function addInterval(day: Date, rule: RepeatRule): Date {
  const n = Math.max(1, Math.floor(rule.interval) || 1);
  if (rule.unit === 'month') {
    const target = new Date(day.getFullYear(), day.getMonth() + n, 1);
    const lastOfMonth = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    return new Date(target.getFullYear(), target.getMonth(), Math.min(day.getDate(), lastOfMonth));
  }
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + (rule.unit === 'week' ? 7 * n : n));
}

/** A rolling task's occurrence dated to `day`. */
function occurrenceOn(task: CalendarEvent, day: Date): CalendarEvent {
  return { ...task, ...shiftDays(task, daysBetween(firstDay(task), day)), occurrenceDate: toIsoDate(day) };
}

/** The day a rolling task is next due: its first day until it's completed, then one interval after the latest completion. */
function rollingDueDay(task: CalendarEvent): Date {
  const completions = Object.values(task.completions ?? {});
  if (!completions.length) return firstDay(task);
  const latest = completions.reduce((a, b) => (new Date(a.at) > new Date(b.at) ? a : b));
  return addInterval(startOfDay(new Date(latest.at)), task.repeat!);
}

/**
 * The checklist for one calendar day. Its tasks are the all-day ones due that day (time-specific
 * ones sit on the timeline), plus:
 * - a task completed that day, shown checked off there even if it was due on another day, so it
 *   can be un-completed from the day it was done (a fixed-schedule repeat stays on its own day);
 * - on today, every unfinished one-off task from earlier days, carried over until it's ticked off;
 * - a rolling repeat has just one open occurrence, due one interval after it was last completed,
 *   and it's carried over once it's overdue. A fixed-schedule repeat is dropped when missed, unless it
 *   carries over: then its latest missed occurrence stays on today's list until done or the next one arrives.
 */
export function buildTaskChecklist(events: CalendarEvent[], day: Date, now: Date = new Date()): TaskChecklistRow[] {
  const dayStart = startOfDay(day);
  const dayIso = toIsoDate(dayStart);
  const today = startOfDay(now);
  const isToday = dayIso === toIsoDate(today);
  const carried: TaskChecklistRow[] = [];
  const onDay: TaskChecklistRow[] = [];

  for (const task of events) {
    if (task.kind !== 'task') continue;
    const mode = taskRepeatMode(task);
    const timed = !!task.start.dateTime;
    const carry = carriesOver(task);
    const movable = !task.repeat || mode === 'rolling' || carry;

    // Open (or fixed-schedule) rows dated to this day.
    if (!timed) {
      if (mode === 'rolling') {
        const due = rollingDueDay(task);
        const occurrence = occurrenceOn(task, due);
        if (!completionFor(occurrence) && !isSnoozedOccurrence(occurrence, now)) {
          if (toIsoDate(due) === dayIso) onDay.push({ event: occurrence, done: false, daysOverdue: 0 });
          else if (isToday && due < today) carried.push({ event: occurrence, done: false, daysOverdue: daysBetween(due, today) });
        }
      } else {
        const occurrence = taskOccurrenceOn(task, dayStart, now);
        if (occurrence && !isSnoozedOccurrence(occurrence, now)) {
          const completion = completionFor(occurrence);
          // A one-off completed on another day is listed there instead.
          const movedAway = completion && movable && toIsoDate(startOfDay(new Date(completion.at))) !== dayIso;
          if (!movedAway) onDay.push({ event: occurrence, done: !!completion, daysOverdue: 0 });
        }
      }
    }

    // A carry-over task with no occurrence of its own today keeps its latest missed one on today's list.
    if (carry && isToday && !taskOccurrenceOn(task, dayStart, now)) {
      const missed = previousOccurrence(task, dayStart);
      if (missed && !completionFor(missed) && !isSnoozedOccurrence(missed, now)) {
        carried.push({ event: missed, done: false, daysOverdue: daysBetween(firstDay(missed), today) });
      }
    }

    if (!task.repeat) {
      // An unfinished one-off carries over to today until it's ticked off.
      if (isToday && firstDay(task) < today && !completionFor(task) && !isSnoozedOccurrence(task, now)) {
        carried.push({ event: task, done: false, daysOverdue: daysBetween(firstDay(task), today) });
      }
    }

    // Completed on this day but due on another — checked off here.
    if (movable) {
      for (const [key, completion] of Object.entries(task.completions ?? {})) {
        if (toIsoDate(startOfDay(new Date(completion.at))) !== dayIso) continue;
        // A repeating task keeps only its latest completion on the calendar; older ones are history.
        if (task.repeat && key !== lastCompletedKey(task)) continue;
        if (!task.repeat) {
          // A one-off completed on its own day is already listed there (all-day) or on the timeline (timed).
          if (key === dayIso) continue;
          onDay.push({ event: task, done: true, daysOverdue: 0 });
        } else if ((mode === 'rolling' && !timed) || carry) {
          // A carry-over occurrence completed on its own day is already listed there (or on the timeline).
          if (carry && key === dayIso) continue;
          onDay.push({ event: occurrenceOn(task, parseIso(key)), done: true, daysOverdue: 0 });
        }
      }
    }
  }

  carried.sort((a, b) => b.daysOverdue - a.daysOverdue);
  onDay.sort((a, b) => Number(a.done) - Number(b.done) || a.event.summary.localeCompare(b.event.summary));
  // Open tasks with a hard deadline come first, soonest deadline first; the rest keep their order.
  const deadline = (row: TaskChecklistRow) => (row.done ? '' : row.event.hardDeadline ?? '');
  return [...carried, ...onDay].sort((a, b) => {
    const x = deadline(a);
    const y = deadline(b);
    return x && y ? x.localeCompare(y) : x ? -1 : y ? 1 : 0;
  });
}

export interface HardDeadlineStatus {
  /** "Due today", "Due tomorrow", "Due Fri, Oct 30", "Overdue since Oct 28". */
  label: string;
  /** 'overdue' once it has passed, 'urgent' for today or tomorrow, 'soon' within three days after that, else 'later'. */
  level: 'overdue' | 'urgent' | 'soon' | 'later';
}

/** How a task's hard deadline reads on `now`, or null when it has none or is done (no longer pressing). */
export function hardDeadlineStatus(task: CalendarEvent, done: boolean, now: Date = new Date()): HardDeadlineStatus | null {
  if (!task.hardDeadline || done) return null;
  const due = parseIso(task.hardDeadline);
  const days = daysBetween(startOfDay(now), due);
  const dayText = due.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  if (days < 0) return { label: `Overdue since ${due.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`, level: 'overdue' };
  if (days === 0) return { label: 'Due today', level: 'urgent' };
  if (days === 1) return { label: 'Due tomorrow', level: 'urgent' };
  return { label: `Due ${dayText}`, level: days <= 4 ? 'soon' : 'later' };
}

export interface SnoozedTaskRow {
  /** The snoozed occurrence (dated to its own day, so completing or waking it targets the right one). */
  event: CalendarEvent;
  until: Date;
}

/** Every task occurrence that's snoozed right now, soonest to return first — so each can be woken early. */
export function buildSnoozedTasks(events: CalendarEvent[], now: Date = new Date()): SnoozedTaskRow[] {
  const rows: SnoozedTaskRow[] = [];
  for (const task of events) {
    if (task.kind !== 'task' || !task.snoozes) continue;
    for (const [key, iso] of Object.entries(task.snoozes)) {
      const until = new Date(iso);
      if (until > now) rows.push({ event: { ...task, occurrenceDate: key }, until });
    }
  }
  return rows.sort((a, b) => a.until.getTime() - b.until.getTime());
}

export interface ScheduledTaskRow {
  /** The task occurrence the row stands for (dated to its own day, so completing or editing targets the right one). */
  event: CalendarEvent;
  /** The day the row is listed under: a vehicle task's due date, otherwise the day it is planned for. */
  date: Date;
  /** Whether that day is already past. */
  overdue: boolean;
}

/**
 * Every task that's on the schedule and not done, one row per task, in date order: a one-off task is listed on its
 * day, a repeating one on its next open occurrence. A vehicle task is listed on its due date, not on the earlier day it
 * starts showing on the calendar, so the list reads in the order things actually fall due. Overdue ones come first.
 */
export function buildScheduledTasks(events: CalendarEvent[], now: Date = new Date()): ScheduledTaskRow[] {
  const today = startOfDay(now);
  const rows: ScheduledTaskRow[] = [];
  for (const task of events) {
    if (task.kind !== 'task') continue;
    let event: CalendarEvent;
    let date: Date;
    if (task.repeat) {
      const key = nextOpenKey(task, now);
      if (!key) continue;
      date = parseIso(key);
      event = occurrenceOn(task, date);
    } else {
      if (completionFor(task)) continue;
      event = task;
      date = task.vehicleTask && task.hardDeadline ? parseIso(task.hardDeadline) : firstDay(task);
    }
    rows.push({ event, date, overdue: date < today });
  }
  return rows.sort((a, b) => a.date.getTime() - b.date.getTime() || a.event.summary.localeCompare(b.event.summary));
}
