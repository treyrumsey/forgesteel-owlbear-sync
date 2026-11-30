import { type JsonObject, hashOf } from '../json.ts';
import { PRUNE_BODIES_SQL, PRUNE_REVISIONS_SQL, REJECTED_SAVES_KEPT, RESTORE_POINTS_KEPT, type RevisionSource, createHeroStore } from './heroes.ts';
import { describe, expect, it, vi } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import { packHero, unpackHero } from './hero-packing.ts';
import { createActivityStore } from './activity.ts';
import { createRoomStore } from './rooms.ts';
import { migrate } from '../db/migrate.ts';
import { openDatabase } from '../db/database.ts';

// The real functions, which a test can make fail once
vi.mock(import('./hero-packing.ts'), { spy: true });

const DAY = 24 * 60 * 60 * 1000;

const setup = (keepLast: number, dailyDays: number) => {
	const db = openDatabase(':memory:');
	migrate(db);
	const clock = { now: Date.parse('2026-11-01T10:00:00Z') };
	const logLines: string[] = [];
	const { recordChange } = createActivityStore(db, () => clock.now);
	const rooms = createRoomStore(db, () => new Date(clock.now).toISOString(), recordChange);
	rooms.createRoom({ id: 'room', name: 'Room', joinCodeHash: 'code', gmKeyHash: 'key' });
	rooms.createSeat({ id: 'seat', roomId: 'room', name: 'Alice', isGm: false });
	const heroes = createHeroStore(db, () => clock.now, { keepLast: keepLast, dailyDays: dailyDays, sessionDays: 91 }, recordChange, line => logLines.push(line));
	const save = (damage: number) => heroes.save({
		roomId: 'room',
		id: 'kalla',
		ownerSeatId: 'seat',
		data: { id: 'kalla', name: 'Kalla', state: { staminaDamage: damage } },
		stampRev: null,
		writer: { seatId: 'seat', deviceId: null, sid: 's1', source: 'device' }
	});
	const kept = () => heroes.listRevisions('room', 'kalla').map(revision => revision.rev).sort((a, b) => a - b);
	return { db: db, clock: clock, heroes: heroes, save: save, kept: kept, logLines: logLines };
};

describe('hero revision retention', () => {
	it('keeps the latest revisions, each day\'s last revision within the daily window, and restore points', () => {
		const { clock, save, kept } = setup(3, 2);

		// Day 1: revs 1-4; day 2: revs 5-6; day 3, an hour later in the day: revs 7-10
		[ 1, 2, 3, 4 ].forEach(save);
		clock.now += DAY;
		[ 5, 6 ].forEach(save);
		clock.now += DAY + (60 * 60 * 1000);
		[ 7, 8, 9, 10 ].forEach(save);

		// Rev 4 was day 1's checkpoint. Day 1 is now outside the 2-day window, but rev 4 is also day 2's restore point.
		expect(kept()).toEqual([ 4, 6, 8, 9, 10 ]);
	});

	it('finds each day\'s last revision from the index, without reading every revision', () => {
		const db = openDatabase(':memory:');
		migrate(db);

		const plan = db.prepare(`EXPLAIN QUERY PLAN ${PRUNE_REVISIONS_SQL}`).all({ room: 'room', hero: 'kalla', latest: 200, keepLast: 100, cutoff: '2026-08-03' });

		const details = plan.map(step => String(step.detail));
		expect(details).toContainEqual(expect.stringMatching(/^SEARCH d USING COVERING INDEX hero_revisions_day \(room_id=\? AND hero_id=\? AND <expr>=\?/));
	});

	it('stores each revision compressed, and returns the hero as it was', () => {
		const { heroes, save } = setup(10, 90);
		save(1);
		save(2);

		expect(heroes.getRevisionData('room', 'kalla', 1)).toEqual({ id: 'kalla', name: 'Kalla', state: { staminaDamage: 1 } });
		expect(heroes.getRevisionData('room', 'kalla', 9)).toBeUndefined();
	});

	it('doesn\'t add a revision for an unchanged save', () => {
		const { save, kept } = setup(10, 90);

		save(1);
		const echo = save(1);

		expect(echo).toMatchObject({ changed: false, rev: 1 });
		expect(kept()).toEqual([ 1 ]);
	});
});

describe('hero merges', () => {
	const setupMerge = () => {
		const { heroes } = setup(100, 90);
		const save = (sid: string, stampRev: number | null, state: Record<string, unknown>) => heroes.save({
			roomId: 'room',
			id: 'kalla',
			ownerSeatId: 'seat',
			data: { id: 'kalla', name: 'Kalla', state: { staminaDamage: 0, notes: '', ...state } },
			stampRev: stampRev,
			writer: { seatId: 'seat', deviceId: null, sid: sid, source: 'device' }
		});
		const current = () => JSON.parse(heroes.get('room', 'kalla')!.data) as { state: Record<string, unknown> };
		return { heroes: heroes, save: save, current: current };
	};

	it('keeps a remote change when a stale debounced copy arrives', () => {
		const { save, current } = setupMerge();
		save('phone', null, {});
		// The GM's laptop takes 5 damage, then the phone saves a note from a copy that hadn't seen it
		save('laptop', 1, { staminaDamage: 5 });
		const result = save('phone', 1, { notes: 'Owes Vex 10gp' });

		expect(result).toMatchObject({ changed: true, rev: 3, baseRev: 1, merged: true, conflicts: [], warning: null });
		expect(current().state).toEqual({ staminaDamage: 5, notes: 'Owes Vex 10gp' });
	});

	it('treats a re-save of a hero another device has since changed as a no-op', () => {
		const { save, current } = setupMerge();
		save('phone', null, {});
		save('laptop', 1, { staminaDamage: 5 });
		save('laptop', 1, { staminaDamage: 6 });

		// The phone applies rev 2 from live sync, and its re-save arrives after rev 3
		const echo = save('phone', 2, { staminaDamage: 5 });

		expect(echo).toMatchObject({ changed: false, rev: 3, merged: true });
		expect(current().state.staminaDamage).toBe(6);
	});

	it('doesn\'t count an unchanged save as the session\'s write', () => {
		const { save, current } = setupMerge();
		save('phone', null, {});
		save('laptop', 1, { staminaDamage: 5 });
		// The phone applies rev 2 and re-saves it unchanged: an echo
		save('phone', 2, { staminaDamage: 5 });
		// Then the phone's hero page, which still holds rev 1, saves a note
		const stale = save('phone', 1, { notes: 'Owes Vex 10gp' });

		expect(stale).toMatchObject({ sessionRev: 1, baseRev: 1, merged: true });
		expect(current().state).toEqual({ staminaDamage: 5, notes: 'Owes Vex 10gp' });
	});

	// A drawer (such as Vitals) keeps the copy it opened with, even after the save it made was merged
	it('merges a session\'s next save against what it sent, when its last save was merged', () => {
		const { save, current } = setupMerge();
		save('phone', null, {});
		save('laptop', 1, { notes: 'Temp stamina from the GM' });
		const merged = save('phone', 1, { staminaDamage: 5 });
		expect(merged).toMatchObject({ rev: 3, merged: true });

		// The phone's drawer still has rev 1 plus its own changes, and takes more damage
		const again = save('phone', 1, { staminaDamage: 6 });

		expect(again).toMatchObject({ rev: 4, sessionRev: 3, baseRev: 3 });
		expect(current().state).toEqual({ staminaDamage: 6, notes: 'Temp stamina from the GM' });
	});

	it('merges a fresh copy of the merged revision against that revision, not against what was sent', () => {
		const { save, current } = setupMerge();
		save('phone', null, {});
		save('laptop', 1, { notes: 'From the GM' });
		save('phone', 1, { staminaDamage: 5 });

		// Live sync applies merged rev 3 on the phone, and its next save comes from that copy
		const fresh = save('phone', 3, { staminaDamage: 6, notes: 'From the GM' });

		expect(fresh).toMatchObject({ rev: 4, baseRev: 3, merged: false });
		expect(current().state).toEqual({ staminaDamage: 6, notes: 'From the GM' });
	});

	describe('when the base revision is no longer kept', () => {
		// Three revisions, of which only the last is kept
		const setupPruned = () => {
			const { heroes, db } = setup(1, 0);
			const save = (sid: string | null, stampRev: number | null, damage: number, source: RevisionSource = 'device') => heroes.save({
				roomId: 'room',
				id: 'kalla',
				ownerSeatId: 'seat',
				data: { id: 'kalla', name: 'Kalla', state: { staminaDamage: damage } },
				stampRev: stampRev,
				writer: { seatId: 'seat', deviceId: null, sid: sid, source: source }
			});
			save('a', null, 1);
			save('a', 1, 2);
			save('a', 1, 3);
			return { heroes: heroes, db: db, save: save };
		};

		it('rejects the save, changing nothing', () => {
			const { db, save } = setupPruned();
			const before = dump(db);

			expect(() => save('b', 1, 9)).toThrow(expect.objectContaining({ name: 'HistoryError', problem: 'missing' }));
			expect(dump(db)).toEqual(before);
		});

		it('still saves without a merge if there\'s no base, or it\'s the current revision', () => {
			const { save } = setupPruned();

			expect(save('b', null, 9)).toMatchObject({ changed: true, rev: 4, merged: false, warning: 'no base for an update' });
			expect(save('c', 4, 10)).toMatchObject({ changed: true, rev: 5, merged: false, warning: null });
		});

		it('still lets imports and restores replace the hero', () => {
			const { save } = setupPruned();

			expect(save(null, 1, 9, 'import')).toMatchObject({ changed: true, rev: 4, warning: null });
			expect(save(null, 1, 10, 'restore')).toMatchObject({ changed: true, rev: 5, warning: null });
		});

		it('still saves a hero that\'s new, deleted or re-created since the base', () => {
			const { heroes, save } = setupPruned();
			heroes.softDelete('room', 'kalla');

			expect(save('b', 1, 9)).toMatchObject({ changed: true, rev: 4, warning: 're-creates a deleted hero' });
			expect(save('c', 1, 10)).toMatchObject({ changed: true, rev: 5, warning: 'base predates this hero\'s re-creation at rev 4' });
			expect(heroes.save({
				roomId: 'room',
				id: 'new',
				ownerSeatId: 'seat',
				data: { id: 'new' },
				stampRev: 7,
				writer: { seatId: 'seat', deviceId: null, sid: 'b', source: 'device' }
			})).toMatchObject({ changed: true, rev: 1, warning: null });
		});
	});
});

type Database = ReturnType<typeof setup>['db'];

// Everything a save can change
const dump = (db: Database) => [ 'heroes', 'hero_revisions', 'hero_session_writes', 'hero_bodies' ].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

describe('compact hero history', () => {
	// `level` is in the body; the rest is in the part
	const hero = (level: number, rage: number, state: JsonObject = {}): JsonObject => ({
		id: 'kalla',
		name: 'Kalla',
		class: { level: level, features: [ { id: 'rage', type: 'Heroic Resource', data: { value: rage } } ] },
		state: { staminaDamage: 0, notes: '', ...state }
	});

	const setupCompact = (keepLast = 100) => {
		const { db, heroes, logLines, clock } = setup(keepLast, 0);
		const save = (sid: string, stampRev: number | null, data: JsonObject) => heroes.save({
			roomId: 'room',
			id: 'kalla',
			ownerSeatId: 'seat',
			data: data,
			stampRev: stampRev,
			writer: { seatId: 'seat', deviceId: null, sid: sid, source: 'device' }
		});
		const current = () => JSON.parse(heroes.get('room', 'kalla')!.data) as JsonObject;
		const bodies = () => db.prepare('SELECT hash FROM hero_bodies ORDER BY rowid').all().map(row => row.hash);
		return { db: db, heroes: heroes, logLines: logLines, clock: clock, save: save, current: current, bodies: bodies };
	};

	// Rev 1, rev 2 from a laptop, and rev 3, a merged save from a phone: the phone's merge copy is what it sent
	const setupMerged = () => {
		const compact = setupCompact();
		compact.save('phone', null, hero(1, 0));
		compact.save('laptop', 1, hero(1, 0, { notes: 'From the GM' }));
		compact.save('phone', 1, hero(2, 0, { staminaDamage: 5 }));
		return compact;
	};

	it('shares a body between revisions and merge copies, and keeps the main hero whole', () => {
		const { db, heroes, save, current, bodies } = setupCompact();

		save('phone', null, hero(1, 0));
		save('laptop', 1, hero(1, 2, { notes: 'From the GM' }));
		save('phone', 1, hero(1, 0, { staminaDamage: 5 }));
		save('phone', 3, hero(2, 2, { staminaDamage: 5, notes: 'From the GM' }));

		const parts = db.prepare('SELECT data FROM hero_revisions ORDER BY rev').all().map(row => JSON.parse(gunzipSync(row.data as Uint8Array).toString('utf8')) as JsonObject);
		expect(parts[1]).toEqual({ state: { staminaDamage: 0, notes: 'From the GM' }, resources: [ [ 'rage', [ 2 ] ] ] });
		expect(bodies()).toHaveLength(2);
		expect([ 1, 2, 3, 4 ].map(rev => heroes.getRevisionData('room', 'kalla', rev))).toEqual([
			hero(1, 0),
			hero(1, 2, { notes: 'From the GM' }),
			hero(1, 2, { staminaDamage: 5, notes: 'From the GM' }),
			hero(2, 2, { staminaDamage: 5, notes: 'From the GM' })
		]);
		expect(current()).toEqual(hero(2, 2, { staminaDamage: 5, notes: 'From the GM' }));
	});

	it('stores a merge copy compactly, and merges the session\'s next save against it', () => {
		const { db, save, current } = setupMerged();

		expect(db.prepare('SELECT body_hash, data_hash FROM hero_session_writes WHERE sid = \'phone\'').get()).toEqual({
			body_hash: hashOf(packHero(hero(2, 0)).body),
			data_hash: hashOf(hero(2, 0, { staminaDamage: 5 }))
		});
		expect(save('phone', 1, hero(2, 0, { staminaDamage: 6 }))).toMatchObject({ rev: 4, baseRev: 3 });
		expect(current()).toEqual(hero(2, 0, { staminaDamage: 6, notes: 'From the GM' }));
		// Once the phone's save isn't merged, its copy is the revision itself
		save('phone', 4, hero(2, 1, { staminaDamage: 6, notes: 'From the GM' }));
		expect(db.prepare('SELECT rev, data, body_hash, data_hash FROM hero_session_writes WHERE sid = \'phone\'').get()).toEqual({ rev: 5, data: null, body_hash: null, data_hash: null });
	});

	// Rows from before migration 005 aren't converted
	it('still merges against whole revisions and merge copies, with or without a hash', () => {
		const { db, heroes, save, current } = setupMerged();
		const whole = (data: JsonObject) => gzipSync(JSON.stringify(data));
		db.prepare('UPDATE hero_revisions SET data = ?, body_hash = NULL WHERE rev = 1').run(whole(hero(1, 0)));
		db.prepare('UPDATE hero_session_writes SET data = ?, body_hash = NULL, data_hash = NULL WHERE sid = \'phone\'').run(whole(hero(2, 0, { staminaDamage: 5 })));

		expect(heroes.getRevisionData('room', 'kalla', 1)).toEqual(hero(1, 0));
		expect(save('tablet', 1, hero(1, 0, { surges: 3 }))).toMatchObject({ rev: 4, baseRev: 1, merged: true });
		expect(save('phone', 1, hero(2, 0, { staminaDamage: 6 }))).toMatchObject({ rev: 5, baseRev: 3, merged: true });
		expect(current()).toEqual(hero(2, 0, { staminaDamage: 6, notes: 'From the GM', surges: 3 }));
	});

	it('deletes a body once no revision or merge copy uses it, and not before', () => {
		const { heroes, save, bodies } = setupCompact(1);
		const bodyOf = (level: number) => hashOf(packHero(hero(level, 0)).body);

		save('phone', null, hero(1, 0));
		save('phone', 1, hero(2, 0));
		expect(bodies()).toEqual([ bodyOf(2) ]);

		// A deleted hero keeps its revisions, so it keeps their bodies too
		heroes.softDelete('room', 'kalla');
		expect(bodies()).toEqual([ bodyOf(2) ]);
	});

	it('keeps a body that only a merge copy uses, until the hero is deleted', () => {
		const { db, heroes, save, bodies } = setupMerged();
		const used = hashOf(packHero(hero(2, 0)).body);
		db.prepare('DELETE FROM hero_revisions WHERE rev = 3').run();

		save('tablet', null, hero(3, 0));
		expect(bodies()).toContain(used);

		heroes.softDelete('room', 'kalla');
		expect(bodies()).not.toContain(used);
		expect(heroes.getRevisionData('room', 'kalla', 4)).toEqual(hero(3, 0));
	});

	it('keeps each hero\'s bodies separate', () => {
		const { db, heroes, save } = setupCompact(1);
		const other = { ...hero(1, 0), id: 'vex' };
		save('phone', null, hero(1, 0));
		heroes.save({ roomId: 'room', id: 'vex', ownerSeatId: 'seat', data: other, stampRev: null, writer: { seatId: 'seat', deviceId: null, sid: 'phone', source: 'device' } });

		save('phone', 1, hero(2, 0));

		expect(db.prepare('SELECT hero_id FROM hero_bodies ORDER BY hero_id').all()).toEqual([ { hero_id: 'kalla' }, { hero_id: 'vex' } ]);
		expect(heroes.getRevisionData('room', 'vex', 1)).toEqual(other);
	});

	it('finds unused bodies from the indexes, without reading every copy', () => {
		const { db } = setupCompact();

		const plan = db.prepare(`EXPLAIN QUERY PLAN ${PRUNE_BODIES_SQL}`).all({ room: 'room', hero: 'kalla' }).map(step => String(step.detail));

		expect(plan).toContainEqual(expect.stringMatching(/^SEARCH b USING .*INDEX sqlite_autoindex_hero_bodies_1 \(room_id=\? AND hero_id=\?/));
		expect(plan).toContainEqual('SEARCH r USING COVERING INDEX hero_revisions_body (room_id=? AND hero_id=? AND body_hash=?)');
		expect(plan).toContainEqual('SEARCH w USING COVERING INDEX hero_session_writes_body (room_id=? AND hero_id=? AND body_hash=?)');
	});

	describe('stores a whole hero, and logs it,', () => {
		const expectWhole = (compact: ReturnType<typeof setupCompact>, rev: number, data: JsonObject) => {
			const row = compact.db.prepare('SELECT data, body_hash FROM hero_revisions WHERE rev = ?').get(rev)!;
			expect(row.body_hash).toBeNull();
			expect(JSON.parse(gunzipSync(row.data as Uint8Array).toString('utf8'))).toEqual(data);
			expect(compact.heroes.getRevisionData('room', 'kalla', rev)).toEqual(data);
			expect(compact.current()).toEqual(data);
		};

		it('when it can\'t be packed', () => {
			const compact = setupCompact();
			vi.mocked(packHero).mockImplementationOnce(() => {
				throw new Error('unexpected shape');
			});

			compact.save('phone', null, hero(1, 0));

			expectWhole(compact, 1, hero(1, 0));
			expect(compact.bodies()).toEqual([]);
			expect(compact.logLines).toEqual([ '  WARNING: stored a whole copy of hero kalla, because a compact one couldn\'t be used: unexpected shape' ]);
		});

		it('when it can\'t be rebuilt, or is rebuilt differently', () => {
			const compact = setupCompact();
			vi.mocked(unpackHero).mockImplementationOnce(() => hero(1, 99));
			compact.save('phone', null, hero(1, 0));
			vi.mocked(unpackHero).mockImplementationOnce(() => {
				throw new Error('no match');
			});
			compact.save('phone', 1, hero(1, 1));

			expectWhole(compact, 2, hero(1, 1));
			expect(compact.bodies()).toEqual([]);
			expect(compact.logLines).toEqual([ expect.stringContaining('the rebuilt hero is different'), expect.stringContaining('no match') ]);
		});

		it('when the body it would share is damaged', () => {
			const compact = setupCompact();
			compact.save('phone', null, hero(1, 0));
			compact.db.exec('UPDATE hero_bodies SET data = x\'00\'');

			compact.save('phone', 1, hero(1, 1));

			expectWhole(compact, 2, hero(1, 1));
			expect(compact.logLines).toHaveLength(1);
		});
	});

	describe('rejects a save that needs damaged history, changing nothing:', () => {
		const zipped = (value: unknown) => gzipSync(JSON.stringify(value));

		it.each<[ string, (db: Database) => unknown ]>([
			[ 'a revision that can\'t be read', db => db.exec('UPDATE hero_revisions SET data = x\'00\' WHERE rev = 1') ],
			[ 'a revision that rebuilds as a different hero', db => db.prepare('UPDATE hero_revisions SET data = ? WHERE rev = 1').run(zipped({ state: {}, resources: [ [ 'rage', [ 5 ] ] ] })) ],
			[ 'a whole revision that\'s a different hero', db => db.prepare('UPDATE hero_revisions SET data = ?, body_hash = NULL WHERE rev = 1').run(zipped(hero(1, 5))) ],
			[ 'a revision that isn\'t a hero', db => db.prepare('UPDATE hero_revisions SET data = ?, body_hash = NULL WHERE rev = 1').run(zipped(null)) ],
			[ 'a body that can\'t be read', db => db.exec('UPDATE hero_bodies SET data = x\'00\'') ],
			[ 'a body that\'s different', db => db.prepare('UPDATE hero_bodies SET data = ?').run(zipped(packHero(hero(9, 0)).body)) ],
			[ 'a body that\'s missing', db => db.exec('DELETE FROM hero_bodies') ]
		])('%s', (_name, damage) => {
			const { db, heroes, save } = setupMerged();
			damage(db);
			const before = dump(db);
			const damaged = expect.objectContaining({ name: 'HistoryError', problem: 'damaged' });

			expect(() => save('tablet', 1, hero(1, 1))).toThrow(damaged);
			expect(() => heroes.getRevisionData('room', 'kalla', 1)).toThrow(damaged);
			expect(dump(db)).toEqual(before);
		});

		it.each<[ string, string, Uint8Array | null ]>([
			[ 'a merge copy that can\'t be read', 'data = ?', new Uint8Array([ 0 ]) ],
			[ 'a merge copy that rebuilds as a different hero', 'data = ?', zipped({ state: {}, resources: [ [ 'rage', [ 5 ] ] ] }) ],
			[ 'a whole merge copy with no hash that can\'t be read', 'data_hash = NULL, body_hash = NULL, data = ?', new Uint8Array([ 0 ]) ]
		])('%s', (_name, change, data) => {
			const { db, save } = setupMerged();
			db.prepare(`UPDATE hero_session_writes SET ${change} WHERE sid = 'phone'`).run(data);
			const before = dump(db);

			expect(() => save('phone', 1, hero(2, 0, { staminaDamage: 6 }))).toThrow(expect.objectContaining({ name: 'HistoryError', problem: 'damaged' }));
			expect(dump(db)).toEqual(before);
		});
	});

	it('doesn\'t need history for a save from the current revision', () => {
		const { db, save } = setupMerged();
		db.exec('DELETE FROM hero_bodies');

		expect(save('tablet', 3, hero(2, 1, { staminaDamage: 5, notes: 'From the GM' }))).toMatchObject({ changed: true, rev: 4, merged: false });
	});
});

describe('restore points', () => {
	const hero = (damage: number, level = 1): JsonObject => ({ id: 'kalla', name: 'Kalla', class: { level: level }, state: { staminaDamage: damage } });

	const setupPoints = (keepLast = 100, dailyDays = 90) => {
		const { db, heroes, clock, logLines } = setup(keepLast, dailyDays);
		let stamp: number | null = null;
		// Each save starts from the current revision, unless it says otherwise
		const saveAt = (time: string, data: JsonObject, source: RevisionSource = 'device') => {
			clock.now = Date.parse(time);
			const result = heroes.save({ roomId: 'room', id: 'kalla', ownerSeatId: 'seat', data: data, stampRev: stamp, writer: { seatId: 'seat', deviceId: null, sid: source === 'device' ? 'phone' : null, source: source } });
			stamp = result.rev;
			return result;
		};
		const points = () => heroes.listRevisions('room', 'kalla').filter(row => row.restore_point_for !== null).map(row => [ row.rev, row.restore_point_for ]);
		const row = (rev: number) => db.prepare('SELECT * FROM hero_revisions WHERE rev = ?').get(rev)!;
		return { db: db, heroes: heroes, logLines: logLines, saveAt: saveAt, points: points, row: row };
	};

	const NOON = [ '2026-12-01', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07' ].map(day => `${day}T12:00:00-05:00`);

	it('keep the hero from before each of its last 3 edit days, and compact the rest', () => {
		const { heroes, saveAt, points, row } = setupPoints();

		// Two changes on 1 Dec, then two on each later day: only a day's first change makes a restore point
		NOON.slice(0, 4).forEach((time, index) => {
			saveAt(time, hero((index * 2) + 1));
			saveAt(time.replace('12:00', '20:00'), hero((index * 2) + 2));
		});
		expect(points()).toEqual([ [ 6, '2026-12-06' ], [ 4, '2026-12-05' ], [ 2, '2026-12-04' ] ]);
		expect(row(2).body_hash).toBeNull();

		saveAt(NOON[4], hero(9));

		expect(points()).toEqual([ [ 8, '2026-12-07' ], [ 6, '2026-12-06' ], [ 4, '2026-12-05' ] ]);
		expect(points()).toHaveLength(RESTORE_POINTS_KEPT);
		expect([ 4, 6, 8 ].map(rev => [ row(rev).body_hash, JSON.parse(gunzipSync(row(rev).data as Uint8Array).toString('utf8')) ])).toEqual([ 4, 6, 8 ].map(damage => [ null, hero(damage) ]));
		expect(row(2).body_hash).toBe(hashOf(packHero(hero(2)).body));
		expect([ 1, 2, 3, 4, 5, 6, 7, 8, 9 ].map(rev => heroes.getRevisionData('room', 'kalla', rev))).toEqual([ 1, 2, 3, 4, 5, 6, 7, 8, 9 ].map(damage => hero(damage)));
		expect(row(9).edit_day).toBe('2026-12-07');
	});

	it('aren\'t made by a save that changes nothing, or by a game that runs past midnight', () => {
		const { saveAt, points } = setupPoints();
		saveAt('2026-12-01T18:00:00-05:00', hero(1));
		saveAt('2026-12-01T22:00:00-05:00', hero(2));
		saveAt('2026-12-02T01:00:00-05:00', hero(3));
		expect(saveAt('2026-12-02T20:00:00-05:00', hero(3))).toMatchObject({ changed: false });
		expect(points()).toEqual([]);

		saveAt('2026-12-02T21:00:00-05:00', hero(4));
		expect(points()).toEqual([ [ 3, '2026-12-02' ] ]);
	});

	it('use the date of a revision from before edit days were stored', () => {
		const { db, saveAt, points } = setupPoints();
		// 10 PM on 1 Dec in New York, but already 2 Dec in UTC
		saveAt('2026-12-02T03:00:00Z', hero(1));
		db.exec('UPDATE hero_revisions SET edit_day = NULL');

		saveAt('2026-12-02T12:00:00-05:00', hero(2));

		expect(points()).toEqual([ [ 1, '2026-12-02' ] ]);
	});

	it('are kept however many revisions follow, without needing a shared body', () => {
		const { db, heroes, saveAt, points } = setupPoints(2, 0);
		saveAt(NOON[0], hero(1));
		Array.from({ length: 10 }, (_, index) => saveAt(NOON[1], hero(10 + index, 2)));
		db.exec('UPDATE hero_bodies SET data = x\'00\'');

		expect(heroes.listRevisions('room', 'kalla').map(revision => revision.rev)).toEqual([ 11, 10, 1 ]);
		expect(points()).toEqual([ [ 1, '2026-12-04' ] ]);
		expect(heroes.getRevisionData('room', 'kalla', 1)).toEqual(hero(1));
	});

	it('include the last version of a deleted hero', () => {
		const { heroes, saveAt, points } = setupPoints();
		saveAt(NOON[0], hero(1));
		heroes.softDelete('room', 'kalla');

		saveAt(NOON[1], hero(2));

		expect(points()).toEqual([ [ 1, '2026-12-04' ] ]);
		expect(heroes.getRevisionData('room', 'kalla', 1)).toEqual(hero(1));
	});

	it('don\'t stop a save if the oldest is damaged: it\'s no longer a restore point, and isn\'t changed', () => {
		const { db, heroes, logLines, saveAt, points, row } = setupPoints();
		NOON.slice(0, 4).forEach((time, index) => saveAt(time, hero(index + 1)));
		db.exec('UPDATE hero_revisions SET data = x\'00\' WHERE rev = 1');

		expect(saveAt(NOON[4], hero(5))).toMatchObject({ changed: true, rev: 5 });

		expect(points().map(([ rev ]) => rev)).toEqual([ 4, 3, 2 ]);
		expect(row(1)).toMatchObject({ data: new Uint8Array([ 0 ]), body_hash: null });
		expect(() => heroes.getRevisionData('room', 'kalla', 1)).toThrow('is damaged');
		expect(logLines).toEqual([ expect.stringContaining('wasn\'t made compact') ]);
	});

	it.each([
		[ 'different', '{"id":"kalla","name":"Someone else"}' ],
		[ 'unreadable', '{"id":' ]
	])('need a main hero that matches its revision: if it\'s %s, a device can\'t save, but the GM can still restore', (_name, data) => {
		const { db, heroes, logLines, saveAt, points } = setupPoints();
		saveAt(NOON[0], hero(1));
		db.prepare('UPDATE heroes SET data = ?').run(data);
		const before = dump(db);

		expect(() => saveAt(NOON[1], hero(2))).toThrow(expect.objectContaining({ name: 'HistoryError', problem: 'damaged' }));
		expect(dump(db)).toEqual(before);

		expect(saveAt(NOON[1], hero(3), 'restore')).toMatchObject({ changed: true, rev: 2 });
		expect(points()).toEqual([]);
		expect(logLines).toEqual([ expect.stringContaining('so there\'s no restore point from before 2026-12-04') ]);
		expect(saveAt(NOON[2], hero(4))).toMatchObject({ changed: true, rev: 3 });
		expect(points()).toEqual([ [ 2, '2026-12-05' ] ]);
		expect(heroes.getRevisionData('room', 'kalla', 2)).toEqual(hero(3));
	});
});

describe('rejected saves', () => {
	const reject = (heroes: ReturnType<typeof setup>['heroes'], damage: number, heroId = 'kalla') => heroes.keepRejected({
		roomId: 'room',
		heroId: heroId,
		seatId: 'seat',
		deviceId: 'phone',
		data: { id: heroId, state: { staminaDamage: damage } },
		reason: 'missing'
	});

	it('are kept whole, without repeating the newest', () => {
		const { db, heroes, save } = setup(10, 90);
		save(1);
		[ 5, 5, 6, 5 ].forEach(damage => reject(heroes, damage));

		const rows = db.prepare('SELECT * FROM hero_rejected_saves ORDER BY id').all();

		expect(rows.map(row => JSON.parse(gunzipSync(row.data as Uint8Array).toString('utf8')))).toEqual([ 5, 6, 5 ].map(damage => ({ id: 'kalla', state: { staminaDamage: damage } })));
		expect(rows[0]).toMatchObject({ room_id: 'room', hero_id: 'kalla', seat_id: 'seat', device_id: 'phone', reason: 'missing', created_at: '2026-11-01T10:00:00.000Z' });
	});

	it('are listed newest first, and read only for their own hero and room, if they aren\'t damaged', () => {
		const { db, heroes, save } = setup(10, 90);
		save(1);
		reject(heroes, 5);
		reject(heroes, 6);

		expect(heroes.listRejected('room', 'kalla')).toEqual([ 2, 1 ].map(id => ({ id: id, seat_id: 'seat', device_id: 'phone', reason: 'missing', created_at: '2026-11-01T10:00:00.000Z' })));
		expect(heroes.getRejectedData('room', 'kalla', 1)).toEqual({ id: 'kalla', state: { staminaDamage: 5 } });
		expect(heroes.getRejectedData('room', 'vex', 1)).toBeUndefined();
		expect(heroes.getRejectedData('other', 'kalla', 1)).toBeUndefined();
		db.prepare('UPDATE hero_rejected_saves SET data = ? WHERE id = 1').run(gzipSync('{"id":"kalla"}'));
		expect(() => heroes.getRejectedData('room', 'kalla', 1)).toThrow(expect.objectContaining({ problem: 'damaged' }));
	});

	it('are limited to each hero\'s newest few, and never reuse an id', () => {
		const { db, heroes, save } = setup(10, 90);
		save(1);
		heroes.save({ roomId: 'room', id: 'vex', ownerSeatId: 'seat', data: { id: 'vex' }, stampRev: null, writer: { seatId: 'seat', deviceId: null, sid: null, source: 'import' } });
		reject(heroes, 0, 'vex');
		Array.from({ length: REJECTED_SAVES_KEPT + 2 }, (_, damage) => reject(heroes, damage));
		const ids = (heroId: string) => db.prepare('SELECT id FROM hero_rejected_saves WHERE hero_id = ? ORDER BY id').all(heroId).map(row => row.id);

		expect(ids('kalla')).toEqual([ 4, 5, 6, 7, 8 ]);
		expect(ids('vex')).toEqual([ 1 ]);
		db.exec('DELETE FROM hero_rejected_saves');
		reject(heroes, 1);
		expect(ids('kalla')).toEqual([ 9 ]);
	});
});
