// Edit days group changes into play sessions. A session that runs past midnight is one edit day, named for the
// local date it started on.

export const DEFAULT_EDIT_DAY_TIME_ZONE = 'America/New_York';

export interface EditDay {
	// The local date it started on, such as 2026-12-04
	day: string;
	lastChangeAt: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const QUIET_MS = 6 * 60 * 60 * 1000;

// Creating one is slow, and this is used on every save
const formats = new Map<string, Intl.DateTimeFormat>();

// Throws a RangeError if the time zone isn't one Intl knows
export const localDate = (at: number, timeZone: string) => {
	let format = formats.get(timeZone);
	if (!format) {
		format = new Intl.DateTimeFormat('en-US', { timeZone: timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' });
		formats.set(timeZone, format);
	}
	const parts = Object.fromEntries(format.formatToParts(at).map(part => [ part.type, part.value ]));
	return `${parts.year}-${parts.month}-${parts.day}`;
};

const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

// The edit day a change made now belongs to. A new one needs a later date than the one the previous edit day
// started on, and either 6 hours without changes, or a date at least 2 days later, so nonstop play still ends
// one. It compares with the day's start, not its last change: after a game that ran from 1 to 2 December, a
// change that evening starts 2 December. An earlier date, such as after changing the time zone, never does.
export const nextEditDay = (previous: EditDay | null, now: number, timeZone: string) => {
	const today = localDate(now, timeZone);
	if (!previous) {
		return today;
	}
	const days = daysBetween(previous.day, today);
	return (days >= 2) || ((days === 1) && (now - previous.lastChangeAt >= QUIET_MS)) ? today : previous.day;
};
