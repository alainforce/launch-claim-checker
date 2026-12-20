import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dateShiftFor, DateMappingError, releaseDateFor, shiftDatesInText, shiftIsoDate, isoToDays, utcDay } from './dates';
import { fixtures } from './fixtures';

const FIXTURE_RELEASE = '2026-12-08'; // a Tuesday

test('release date = load day + 14, weekends move to the following Monday', () => {
  assert.equal(releaseDateFor('2027-01-05'), '2027-01-19'); // Tue + 14 = Tue
  assert.equal(releaseDateFor('2027-01-02'), '2027-01-18'); // Sat + 14 = Sat -> Mon
  assert.equal(releaseDateFor('2027-01-03'), '2027-01-18'); // Sun + 14 = Sun -> Mon
  assert.equal(releaseDateFor('2027-01-01'), '2027-01-15'); // Fri + 14 = Fri
  assert.equal(releaseDateFor('2026-12-25'), '2027-01-08'); // crosses the year
});

test('load day is the UTC calendar day', () => {
  assert.equal(utcDay(new Date('2027-01-05T23:30:00-08:00')), '2027-01-06');
});

test('offset is computed from the (weekday-adjusted) release date', () => {
  const shift = dateShiftFor(FIXTURE_RELEASE, releaseDateFor('2027-01-02'));
  assert.deepEqual(shift, { fixtureReleaseDate: FIXTURE_RELEASE, releaseDate: '2027-01-18', offsetDays: 41 });
  assert.equal(shiftIsoDate(FIXTURE_RELEASE, shift), '2027-01-18');
  assert.equal(shiftIsoDate('2027-02-16', shift), '2027-03-29');
});

test('invalid ISO dates fail', () => {
  assert.throws(() => isoToDays('2026-02-30'), DateMappingError);
  assert.throws(() => isoToDays('2026-1-5'), DateMappingError);
});

test('dates in text keep their format', () => {
  const shift = dateShiftFor(FIXTURE_RELEASE, '2027-01-19'); // +42 days
  const r = shiftDatesInText('Decided (2026-10-14). Ships on December 8. Final: December 8, 2026.', shift);
  assert.equal(r.text, 'Decided (2026-11-25). Ships on January 19. Final: January 19, 2027.');
  assert.deepEqual(r.changes.map((c) => c.from), ['2026-10-14', 'December 8', 'December 8, 2026']);
});

test('a "Month D" without a year is read in the year closest to the fixture release', () => {
  const shift = dateShiftFor(FIXTURE_RELEASE, '2027-01-19');
  // January 5 near 2026-12-08 means 2027-01-05, not 2026-01-05.
  assert.equal(shiftDatesInText('Beta ends January 5.', shift).text, 'Beta ends February 16.');
});

test('a weekday next to a date fails loudly', () => {
  const shift = dateShiftFor(FIXTURE_RELEASE, '2027-01-19');
  for (const t of ['Available Tuesday, December 8.', 'Available on Tue December 8.', 'Available December 8 (Tuesday).', 'Due 2026-12-08, Tuesday.']) {
    assert.throws(() => shiftDatesInText(t, shift), /weekday name next to a date/, t);
  }
  // A weekday elsewhere in the text is fine (the draft's "your whole Friday").
  assert.doesNotThrow(() => shiftDatesInText("Shouldn't take your whole Friday. Wardloom 3.0 is available on December 8.", shift));
});

test('unrecognised date-like text fails loudly', () => {
  const shift = dateShiftFor(FIXTURE_RELEASE, '2027-01-19');
  for (const t of ['Ships in December.', 'Ships 8 December.', 'Ships Dec 8.', 'Ships 12/08/2026.', 'Ships in 2027.', 'Ships in Q1.', 'Ships December 8th.', 'Ships 2026-12.']) {
    assert.throws(() => shiftDatesInText(t, shift), /unrecognised date-like text/, t);
  }
  // Durations, versions and counts are not dates.
  for (const t of ['Kept for 90 days.', 'Caches the next 14 days.', 'Wardloom 2.x and 3.0.', 'Limit: 5,000 shifts.', 'Staff may swap.']) {
    assert.doesNotThrow(() => shiftDatesInText(t, shift), t);
  }
});

test('every fixture text goes through the date mapping; only the expected dates change', () => {
  const shift = dateShiftFor(FIXTURE_RELEASE, '2027-01-19');
  const changed: string[] = [];
  const run = (where: string, text: string | null | undefined) => {
    if (!text) return;
    for (const c of shiftDatesInText(text, shift, where).changes) changed.push(`${where}: ${c.from} -> ${c.to}`);
  };
  run('draft', fixtures.draft.body);
  run('draft title', fixtures.draft.title);
  for (const p of fixtures.pages.pages) {
    run(`page ${p.id} title`, p.title);
    run(`page ${p.id}`, p.body);
  }
  for (const i of fixtures.release.issues) {
    run(`${i.key} summary`, i.fields.summary);
    run(`${i.key} description`, i.fields.description);
  }
  for (const v of fixtures.release.versions) run(`version ${v.name} description`, v.description);
  assert.deepEqual(changed, [
    'draft: December 8 -> January 19',
    'page 910012: 2026-10-14 -> 2026-11-25',
    'page 910014: 2026-09-30 -> 2026-11-11',
    'page 910015: 2026-10-21 -> 2026-12-02',
  ]);
});
