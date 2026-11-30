import { describe, expect, it } from 'vitest';
import { localDate, nextEditDay } from './edit-days.ts';

const NEW_YORK = 'America/New_York';

// Runs changes at these times, each following the last, and returns the edit day of each
const editDays = (times: string[], timeZone = NEW_YORK) => {
	let previous: { day: string, lastChangeAt: number } | null = null;
	return times.map(time => {
		const at = Date.parse(time);
		const day: string = nextEditDay(previous, at, timeZone);
		previous = { day: day, lastChangeAt: at };
		return day;
	});
};

describe('localDate', () => {
	it('is the date in the time zone, not in UTC', () => {
		const at = Date.parse('2026-12-02T03:30:00Z');

		expect(localDate(at, NEW_YORK)).toBe('2026-12-01');
		expect(localDate(at, 'UTC')).toBe('2026-12-02');
		expect(() => localDate(at, 'Nowhere/Land')).toThrow(RangeError);
	});
});

describe('nextEditDay', () => {
	it('starts with today\'s local date', () => {
		expect(nextEditDay(null, Date.parse('2026-12-02T03:30:00Z'), NEW_YORK)).toBe('2026-12-01');
	});

	it.each<[ string, string[], string[] ]>([
		[ 'separate days', [ '2026-12-01T12:00:00-05:00', '2026-12-04T12:00:00-05:00', '2026-12-05T12:00:00-05:00', '2026-12-06T12:00:00-05:00' ], [ '2026-12-01', '2026-12-04', '2026-12-05', '2026-12-06' ] ],
		[ 'noon and 8 PM on the same day as one', [ '2026-12-01T12:00:00-05:00', '2026-12-01T20:00:00-05:00' ], [ '2026-12-01', '2026-12-01' ] ],
		[ 'a game past midnight as one, and a change that evening as a new one', [ '2026-12-01T18:00:00-05:00', '2026-12-01T23:59:59-05:00', '2026-12-02T01:00:00-05:00', '2026-12-02T20:00:00-05:00' ], [ '2026-12-01', '2026-12-01', '2026-12-01', '2026-12-02' ] ],
		[ 'a gap just under 6 hours past midnight as the same one', [ '2026-12-01T22:00:00-05:00', '2026-12-02T03:59:59.999-05:00' ], [ '2026-12-01', '2026-12-01' ] ],
		[ 'a gap of exactly 6 hours past midnight as a new one', [ '2026-12-01T22:00:00-05:00', '2026-12-02T04:00:00-05:00' ], [ '2026-12-01', '2026-12-02' ] ],
		[ 'nonstop changes as a new one two dates later', [ '2026-12-01T20:00:00-05:00', '2026-12-02T01:00:00-05:00', '2026-12-02T06:00:00-05:00', '2026-12-02T11:00:00-05:00', '2026-12-02T16:00:00-05:00', '2026-12-02T21:00:00-05:00', '2026-12-02T23:59:00-05:00', '2026-12-03T00:00:00-05:00' ], [ ...Array(7).fill('2026-12-01'), '2026-12-03' ] ],
		[ 'six real hours, not six on the clock, when daylight saving starts', [ '2027-03-13T23:30:00-05:00', '2027-03-14T06:29:00-04:00', '2027-03-14T12:29:00-04:00' ], [ '2027-03-13', '2027-03-13', '2027-03-14' ] ],
		[ 'six real hours, not six on the clock, when it ends', [ '2026-10-31T23:30:00-04:00', '2026-11-01T04:30:00-05:00' ], [ '2026-10-31', '2026-11-01' ] ],
		[ 'a month and year end as new ones', [ '2026-12-31T12:00:00-05:00', '2027-01-01T12:00:00-05:00' ], [ '2026-12-31', '2027-01-01' ] ]
	])('treats %s', (_name, times, days) => {
		expect(editDays(times)).toEqual(days);
	});

	it('never goes back to an earlier date', () => {
		const previous = { day: '2026-12-05', lastChangeAt: Date.parse('2026-12-01T00:00:00Z') };

		expect(nextEditDay(previous, Date.parse('2026-12-03T12:00:00Z'), NEW_YORK)).toBe('2026-12-05');
	});
});
