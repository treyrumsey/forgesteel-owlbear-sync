import { DEFAULT_EDIT_DAY_TIME_ZONE, nextEditDay } from '../edit-days.ts';
import type { DatabaseSync } from 'node:sqlite';

export interface ActivityRow {
	edit_day: string | null;
	changed_at: string | null;
	dirty_since: string | null;
}

// When anything in the database last changed, so it's only copied when there's something new (snapshots.ts).
// A change is anything a copy would be needed to bring back. Last-used and last-export times, and audit entries
// by themselves, aren't changes.
export const createActivityStore = (db: DatabaseSync, now: () => number, timeZone = DEFAULT_EDIT_DAY_TIME_ZONE) => {
	const sql = {
		get: db.prepare('SELECT edit_day, changed_at, dirty_since FROM activity WHERE id = 1'),
		record: db.prepare('UPDATE activity SET edit_day = :day, changed_at = :at, dirty_since = COALESCE(dirty_since, :at) WHERE id = 1'),
		markCopied: db.prepare('UPDATE activity SET dirty_since = NULL WHERE id = 1')
	};

	const get = () => sql.get.get() as unknown as ActivityRow;

	return {
		get: get,
		// Must be in the same transaction as the change, so a change that's undone isn't recorded, and one that
		// isn't is never missed
		recordChange: () => {
			if (!db.isTransaction) {
				throw new Error('A change must be recorded in its own transaction');
			}
			const at = now();
			const { edit_day: day, changed_at: changedAt } = get();
			const previous = (day !== null) && (changedAt !== null) ? { day: day, lastChangeAt: Date.parse(changedAt) } : null;
			sql.record.run({ day: nextEditDay(previous, at, timeZone), at: new Date(at).toISOString() });
		},
		markCopied: () => {
			sql.markCopied.run();
		}
	};
};

export type ActivityStore = ReturnType<typeof createActivityStore>;
