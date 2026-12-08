// Run with: node --test functions/shared-item-alert.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { composeSharedItemAlert } = require('./shared-item-alert');

const base = { kind: 'task', summary: 'Pick up turkey', createdByUid: 'u1', createdByName: 'Nathan Geier', isPrivate: false };

test('a timed task reads like the example', () => {
  const alert = composeSharedItemAlert({ ...base, start: { dateTime: '2026-11-23T15:00:00-06:00' } });
  assert.equal(alert.title, 'Nathan added a task');
  assert.equal(alert.body, 'Pick up turkey\nMon, Nov 23 3:00pm');
  assert.equal(alert.date, '2026-11-23');
  assert.equal(alert.itemKind, 'task');
});

test('an all-day event has no time', () => {
  const alert = composeSharedItemAlert({ ...base, kind: 'event', start: { date: '2026-11-26' } });
  assert.equal(alert.title, 'Nathan added an event');
  assert.equal(alert.body, 'Pick up turkey\nThu, Nov 26');
});

test('private, anonymous and untitled items alert nobody', () => {
  const start = { date: '2026-11-26' };
  assert.equal(composeSharedItemAlert({ ...base, start, isPrivate: true }), null);
  assert.equal(composeSharedItemAlert({ ...base, start, createdByUid: undefined }), null);
  assert.equal(composeSharedItemAlert({ ...base, start, summary: '' }), null);
});

test('an email creator falls back to the part before the @', () => {
  assert.equal(composeSharedItemAlert({ ...base, start: { date: '2026-11-26' }, createdByName: 'kelly@example.com' }).title, 'kelly added a task');
});
