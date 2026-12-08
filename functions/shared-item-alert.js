/**
 * The alert sent to the rest of the family when someone adds a shared calendar item
 * ("Nathan added a task: Pick up turkey, Mon, Nov 23 3:00pm").
 */

const TIME_ZONE = 'America/Chicago';

/** A creator's first name: "Nathan Geier" -> "Nathan"; an email falls back to the part before the @. */
function firstName(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return 'Someone';
  return trimmed.includes('@') ? trimmed.split('@')[0] : trimmed.split(/\s+/)[0];
}

/** "Mon, Nov 23 3:00pm", or "Mon, Nov 23" for an all-day item; null when the item has no start. */
function whenLabel(start) {
  const timed = !!start?.dateTime;
  const date = timed ? new Date(start.dateTime) : start?.date ? new Date(`${start.date}T12:00:00Z`) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  const zone = timed ? TIME_ZONE : 'UTC';
  const day = date.toLocaleDateString('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric' });
  if (!timed) return day;
  const time = date.toLocaleTimeString('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' })
    .replace(/\s/g, '').toLowerCase();
  return `${day} ${time}`;
}

/** The item's first day as "YYYY-MM-DD" (Central time for a timed one). */
function startDateStr(start) {
  if (start?.dateTime) return new Date(start.dateTime).toLocaleDateString('en-CA', { timeZone: TIME_ZONE });
  return start?.date || null;
}

/**
 * Whether and how to alert about a newly created calendar item. Returns null when nobody should be
 * told: a private item, one with no known creator (imports and migrations), one with no title, or one with no start day.
 * Otherwise { title, body, itemKind, date, creatorUid }.
 */
function composeSharedItemAlert(item) {
  if (!item || item.isPrivate === true || !item.createdByUid || !item.summary) return null;
  const isTask = item.kind === 'task';
  const when = whenLabel(item.start);
  const date = startDateStr(item.start);
  if (!date) return null;
  return {
    title: `${firstName(item.createdByName)} added ${isTask ? 'a task' : 'an event'}`,
    body: [item.summary, when].filter(Boolean).join('\n'),
    itemKind: isTask ? 'task' : 'event',
    date,
    creatorUid: item.createdByUid
  };
}

module.exports = { composeSharedItemAlert, firstName, whenLabel };
