import { type Services, createServices } from '../services.ts';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildRoomExport, importRoom } from '../room-export.ts';
import { openDatabase, transaction } from '../db/database.ts';
import type { DatabaseSync } from 'node:sqlite';
import { createActivityStore } from './activity.ts';
import { migrate } from '../db/migrate.ts';

const HOUR = 60 * 60 * 1000;

let db: DatabaseSync;
let s: Services;
let clock: number;
let activity: ReturnType<typeof createActivityStore>;

const saveHero = (id: string, damage: number) => s.heroes.save({
	roomId: 'room',
	id: id,
	ownerSeatId: 'gm',
	data: { id: id, state: { staminaDamage: damage } },
	stampRev: null,
	writer: { seatId: 'gm', deviceId: null, sid: null, source: 'import' }
});

const reject = (damage: number) => s.heroes.keepRejected({ roomId: 'room', heroId: 'kalla', seatId: 'gm', deviceId: null, data: { id: 'kalla', damage: damage }, reason: 'missing' });

// A room with one of everything, all of it already copied
beforeEach(() => {
	db = openDatabase(':memory:');
	migrate(db);
	clock = Date.parse('2026-12-01T17:00:00Z');
	s = createServices({ db: db, secrets: { jwt: 'a', jwtRefresh: 'b', tokenHash: 'c' }, now: () => clock });
	activity = createActivityStore(db, () => clock);
	s.rooms.createRoom({ id: 'room', name: 'Room', joinCodeHash: 'code', gmKeyHash: 'key' });
	s.rooms.createSeat({ id: 'gm', roomId: 'room', name: 'GM', isGm: true });
	s.rooms.createDevice({ id: 'laptop', seatId: 'gm', tokenHash: 'laptop', label: 'Laptop' });
	s.rooms.createDevice({ id: 'lost', seatId: 'gm', tokenHash: 'lost', label: 'Lost' });
	s.rooms.revokeDevice('lost');
	saveHero('kalla', 1);
	saveHero('gone', 1);
	s.heroes.softDelete('room', 'gone');
	reject(1);
	s.homebrew.save('room', 'hb', { id: 'hb', name: 'House rules' }, 'gm');
	s.homebrew.save('room', 'old', { id: 'old' }, 'gm');
	s.homebrew.softDelete('room', 'old');
	s.seatData.put('gm', 'session', { id: 'session' });
	activity.markCopied();
	clock += HOUR;
});

describe('the activity record', () => {
	it('starts as changed, at no particular time', () => {
		const fresh = openDatabase(':memory:');
		migrate(fresh);

		expect(createActivityStore(fresh, () => 0).get()).toEqual({ edit_day: null, changed_at: null, dirty_since: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) });
	});

	it('keeps the first change since the last copy, and the latest one with its edit day', () => {
		saveHero('kalla', 2);
		clock += 8 * HOUR;
		saveHero('kalla', 3);
		// 9 PM, then 2 AM: still the same edit day
		clock = Date.parse('2026-12-02T07:00:00Z');
		saveHero('kalla', 4);

		expect(activity.get()).toEqual({ edit_day: '2026-12-01', changed_at: '2026-12-02T07:00:00.000Z', dirty_since: '2026-12-01T18:00:00.000Z' });

		activity.markCopied();
		expect(activity.get()).toEqual({ edit_day: '2026-12-01', changed_at: '2026-12-02T07:00:00.000Z', dirty_since: null });
		clock += 10 * HOUR;
		saveHero('kalla', 5);
		expect(activity.get()).toEqual({ edit_day: '2026-12-02', changed_at: '2026-12-02T17:00:00.000Z', dirty_since: '2026-12-02T17:00:00.000Z' });
	});

	it('refuses a change that isn\'t in a transaction', () => {
		expect(() => activity.recordChange()).toThrow('in its own transaction');
		expect(activity.get().dirty_since).toBeNull();
	});

	it.each<[ string, () => unknown ]>([
		[ 'a new room', () => s.rooms.createRoom({ id: 'other', name: 'Other', joinCodeHash: 'code2', gmKeyHash: 'key2' }) ],
		[ 'a new join code', () => s.rooms.setJoinCodeHash('room', 'code3') ],
		[ 'a new seat', () => s.rooms.createSeat({ id: 'alice', roomId: 'room', name: 'Alice', isGm: false }) ],
		[ 'a renamed seat', () => s.rooms.renameSeat('gm', 'Director') ],
		[ 'a device joining', () => s.rooms.createDevice({ id: 'phone', seatId: 'gm', tokenHash: 'phone', label: 'Phone' }) ],
		[ 'a device being disconnected', () => s.rooms.revokeDevice('laptop') ],
		[ 'a new hero', () => saveHero('vex', 1) ],
		[ 'a changed hero', () => saveHero('kalla', 2) ],
		[ 'a deleted hero', () => s.heroes.softDelete('room', 'kalla') ],
		[ 'a deleted hero brought back', () => saveHero('gone', 1) ],
		[ 'a kept rejected save', () => reject(2) ],
		[ 'new homebrew', () => s.homebrew.save('room', 'new', { id: 'new' }, 'gm') ],
		[ 'changed homebrew', () => s.homebrew.save('room', 'hb', { id: 'hb', name: 'New rules' }, 'gm') ],
		[ 'deleted homebrew', () => s.homebrew.softDelete('room', 'hb') ],
		[ 'deleted homebrew brought back', () => s.homebrew.save('room', 'old', { id: 'old' }, 'gm') ],
		[ 'new seat data', () => s.seatData.put('gm', 'hidden-setting-ids', [ 'orden' ]) ],
		[ 'changed seat data', () => s.seatData.put('gm', 'session', { id: 'session', round: 2 }) ],
		[ 'cleared seat data', () => s.seatData.put('gm', 'session', null) ]
	])('records %s, unless it\'s undone', (_name, change) => {
		expect(() => transaction(db, () => {
			change();
			throw new Error('undo');
		})).toThrow('undo');
		expect(activity.get().dirty_since).toBeNull();

		change();
		expect(activity.get()).toMatchObject({ changed_at: '2026-12-01T18:00:00.000Z', dirty_since: '2026-12-01T18:00:00.000Z' });
	});

	it.each<[ string, () => unknown ]>([
		[ 'a device being used', () => s.rooms.touchDevice('laptop') ],
		[ 'an export', () => s.rooms.markExported('room') ],
		[ 'an audit entry', () => s.rooms.audit({ roomId: 'room', action: 'room.exported' }) ],
		[ 'the same seat name', () => s.rooms.renameSeat('gm', 'GM') ],
		[ 'disconnecting a device twice', () => s.rooms.revokeDevice('lost') ],
		[ 'the same hero', () => saveHero('kalla', 1) ],
		[ 'deleting a hero twice', () => s.heroes.softDelete('room', 'gone') ],
		[ 'the same rejected save', () => reject(1) ],
		[ 'the same homebrew', () => s.homebrew.save('room', 'hb', { name: 'House rules', id: 'hb' }, 'gm') ],
		[ 'deleting homebrew twice', () => s.homebrew.softDelete('room', 'old') ],
		[ 'the same seat data', () => s.seatData.put('gm', 'session', { id: 'session' }) ],
		[ 'empty seat data that was never saved', () => s.seatData.put('gm', 'hidden-setting-ids', null) ]
	])('doesn\'t record %s', (_name, work) => {
		work();

		expect(activity.get().dirty_since).toBeNull();
	});

	it('doesn\'t rewrite seat data that\'s the same', () => {
		const before = db.prepare('SELECT * FROM seat_data').all();

		s.seatData.put('gm', 'session', { id: 'session' });

		expect(db.prepare('SELECT * FROM seat_data').all()).toEqual(before);
	});

	it('records a real import, but not a dry run', () => {
		const payload = buildRoomExport(s, 'room');
		payload.heroes.push({ ...payload.heroes[0], id: 'vex', data: { id: 'vex' } });
		const principal = { roomId: 'room', seatId: 'gm', seatName: 'GM', isGm: true, deviceId: 'laptop', sid: 'sid' };

		expect(importRoom(s, principal, payload, true).heroes.created).toBe(1);
		expect(activity.get().dirty_since).toBeNull();

		expect(importRoom(s, principal, payload, false).heroes.created).toBe(1);
		expect(activity.get().dirty_since).toBe('2026-12-01T18:00:00.000Z');
	});
});
