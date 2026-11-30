import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db/database.ts';

export type SeatDataKey = 'session' | 'hidden-setting-ids';

// Each seat's own Forge Steel session and hidden sourcebook ids
export const createSeatDataStore = (db: DatabaseSync, nowIso: () => string, recordChange: () => void) => {
	const sql = {
		get: db.prepare('SELECT data FROM seat_data WHERE seat_id = ? AND key = ?'),
		put: db.prepare(`
			INSERT INTO seat_data (seat_id, key, data, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT (seat_id, key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
	};

	// A key that was never saved reads as null
	const getText = (seatId: string, key: SeatDataKey) => {
		return (sql.get.get(seatId, key) as { data: string } | undefined)?.data ?? 'null';
	};

	return {
		get: (seatId: string, key: SeatDataKey) => JSON.parse(getText(seatId, key)) as unknown,
		// Forge Steel often saves the same data again, which isn't a change
		put: (seatId: string, key: SeatDataKey, value: unknown) => transaction(db, () => {
			const text = JSON.stringify(value ?? null);
			if (text !== getText(seatId, key)) {
				sql.put.run(seatId, key, text, nowIso());
				recordChange();
			}
		})
	};
};

export type SeatDataStore = ReturnType<typeof createSeatDataStore>;
