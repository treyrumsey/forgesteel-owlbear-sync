import { afterEach, describe, expect, it, vi } from 'vitest';
import { chooseSnapshots, copyBeforeMigration, createSnapshotter, isCopyDue, listSnapshots, pendingMigration, withUpgradedCopy } from './snapshots.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { getSchemaVersion, loadMigrations, migrate } from './db/migrate.ts';
import { createServices } from './services.ts';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { openDatabase } from './db/database.ts';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const DAY = 24 * 60 * 60 * 1000;

const setup = () => {
	const dir = mkdtempSync(join(tmpdir(), 'sync-steel-snapshots-'));
	const db = openDatabase(join(dir, 'live.db'));
	migrate(db);
	// The migration dates the first changes with the real time, not this clock's
	db.exec('UPDATE activity SET dirty_since = NULL');
	const clock = { now: Date.parse('2026-11-22T12:00:00Z') };
	const s = createServices({ db: db, secrets: { jwt: 'a', jwtRefresh: 'b', tokenHash: 'c' }, now: () => clock.now });
	s.rooms.createRoom({ id: 'room', name: 'Thursday group', joinCodeHash: 'code', gmKeyHash: 'key' });
	s.rooms.createSeat({ id: 'gm', roomId: 'room', name: 'GM', isGm: true });
	const saveKalla = (damage: number) => s.heroes.save({
		roomId: 'room',
		id: 'kalla',
		ownerSeatId: 'gm',
		data: { id: 'kalla', name: 'Kalla', state: { staminaDamage: damage } },
		stampRev: null,
		writer: { seatId: 'gm', deviceId: null, sid: null, source: 'device' }
	});
	const logLines: string[] = [];
	// A new one is what a restarted server has
	const createSnapshots = () => createSnapshotter({ db: db, dir: join(dir, 'snapshots'), keep: 3, keepWeekly: 2, now: () => clock.now, log: line => logLines.push(line) });
	const snapshots = createSnapshots();
	return { dir: dir, snapshotDir: join(dir, 'snapshots'), db: db, clock: clock, saveKalla: saveKalla, snapshots: snapshots, createSnapshots: createSnapshots, logLines: logLines };
};

const HOUR = 60 * 60 * 1000;

// The stamina damage in a copy
const damageIn = (path: string) => {
	const copy = openDatabase(path);
	const row = copy.prepare('SELECT data FROM heroes WHERE id = \'kalla\'').get() as { data: string };
	copy.close();
	return (JSON.parse(row.data) as { state: { staminaDamage: number } }).state.staminaDamage;
};

describe('isCopyDue', () => {
	const now = Date.parse('2026-12-02T12:00:00Z');
	const ago = (ms: number) => new Date(now - ms).toISOString();

	it.each([
		[ 'nothing to copy', null, ago(100 * HOUR), false ],
		[ 'changes, but no time for them', ago(0), null, true ],
		[ 'a change just under 6 hours ago', ago(10 * HOUR), ago((6 * HOUR) - 1), false ],
		[ 'a change 6 hours ago', ago(10 * HOUR), ago(6 * HOUR), true ],
		[ 'changes for just under 24 hours, and still going', ago((24 * HOUR) - 1), ago(0), false ],
		[ 'changes for 24 hours, and still going', ago(24 * HOUR), ago(0), true ]
	])('with %s', (_name, dirtySince, changedAt, due) => {
		expect(isCopyDue({ edit_day: '2026-12-01', dirty_since: dirtySince, changed_at: changedAt }, now)).toBe(due);
	});
});

describe('chooseSnapshots', () => {
	// What's kept after each day's copy, when only what was kept before is still there
	const keepAfter = (days: string[], keep = 3, keepWeekly = 2) => days.reduce<string[]>((kept, day) => chooseSnapshots([ ...kept, day ], keep, keepWeekly), []);

	const everyDay = (from: string, count: number, step = 1) => Array.from({ length: count }, (_, index) => new Date(Date.parse(from) + (index * step * DAY)).toISOString().slice(0, 10));

	it('keeps the last 5 sessions of weekly play', () => {
		expect(keepAfter(everyDay('2026-10-01', 12, 7))).toEqual([ '2026-12-17', '2026-12-10', '2026-12-03', '2026-11-26', '2026-11-19' ]);
	});

	it('keeps 3 sessions, and the last one from each of 2 earlier weeks, when playing Monday, Wednesday and Friday', () => {
		const days = everyDay('2026-11-02', 35).filter(day => [ 1, 3, 5 ].includes(new Date(day).getUTCDay()));

		// Through Friday 4 December, then Monday the 7th and Wednesday the 9th
		expect(keepAfter(days.filter(day => day <= '2026-12-04'))).toEqual([ '2026-12-04', '2026-12-02', '2026-11-30', '2026-11-27', '2026-11-20' ]);
		expect(keepAfter([ ...days, '2026-12-07' ])).toEqual([ '2026-12-07', '2026-12-04', '2026-12-02', '2026-11-30', '2026-11-27' ]);
		expect(keepAfter([ ...days, '2026-12-07', '2026-12-09' ])).toEqual([ '2026-12-09', '2026-12-07', '2026-12-04', '2026-12-02', '2026-11-27' ]);
	});

	it('keeps 3 days, and the last one from each of 2 earlier weeks, when playing every day', () => {
		// Through Sunday 6 December: the rest of that week is left out
		expect(keepAfter(everyDay('2026-11-02', 35))).toEqual([ '2026-12-06', '2026-12-05', '2026-12-04', '2026-11-29', '2026-11-22' ]);
		// Through Wednesday 9 December
		expect(keepAfter(everyDay('2026-11-02', 38))).toEqual([ '2026-12-09', '2026-12-08', '2026-12-07', '2026-12-06', '2026-11-29' ]);
	});

	it('treats the days around a new year as one ISO week', () => {
		// 28 December to 3 January is one week
		expect(chooseSnapshots([ '2026-12-20', '2026-12-27', '2026-12-28', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03' ], 3, 2)).toEqual([ '2027-01-03', '2027-01-02', '2027-01-01', '2026-12-27', '2026-12-20' ]);
	});

	it('follows the same rule for 14 daily snapshots from before it', () => {
		expect(chooseSnapshots(everyDay('2026-11-17', 14), 3, 2)).toEqual([ '2026-11-30', '2026-11-29', '2026-11-28', '2026-11-27', '2026-11-22' ]);
	});

	it('keeps everything if there isn\'t much, and no weekly ones if there are none to keep', () => {
		expect(chooseSnapshots([], 3, 2)).toEqual([]);
		expect(chooseSnapshots([ '2026-12-01', '2026-12-04' ], 3, 2)).toEqual([ '2026-12-04', '2026-12-01' ]);
		expect(chooseSnapshots(everyDay('2026-11-17', 14), 1, 0)).toEqual([ '2026-11-30' ]);
	});
});

describe('database snapshots', () => {
	// The change in setup is at 7 AM in New York on 22 November
	it('are made once changes stop for 6 hours, named for their edit day, and not repeated until something changes', () => {
		const { clock, saveKalla, snapshots, createSnapshots, snapshotDir } = setup();
		saveKalla(1);
		clock.now += (6 * HOUR) - 1;
		expect(snapshots.snapshotIfDue()).toBeNull();

		clock.now += 1;
		expect(snapshots.snapshotIfDue()).toMatch(/sync-steel-2026-11-22\.db$/);

		clock.now += 30 * DAY;
		expect(snapshots.snapshotIfDue()).toBeNull();
		expect(createSnapshots().snapshotIfDue()).toBeNull();
		saveKalla(1);
		clock.now += DAY;
		expect(snapshots.snapshotIfDue()).toBeNull();
		expect(listSnapshots(snapshotDir)).toEqual([ 'sync-steel-2026-11-22.db' ]);
	});

	it('include a whole game that runs past midnight, under the day it started', () => {
		const { clock, saveKalla, snapshots } = setup();
		clock.now += 6 * HOUR;
		snapshots.snapshotIfDue();
		clock.now = Date.parse('2026-12-01T18:00:00-05:00');
		saveKalla(1);
		clock.now = Date.parse('2026-12-01T23:00:00-05:00');
		saveKalla(2);
		clock.now = Date.parse('2026-12-02T01:00:00-05:00');
		saveKalla(3);
		clock.now = Date.parse('2026-12-02T06:59:00-05:00');
		expect(snapshots.snapshotIfDue()).toBeNull();

		clock.now = Date.parse('2026-12-02T07:00:00-05:00');
		const path = snapshots.snapshotIfDue() as string;

		expect(path).toMatch(/sync-steel-2026-12-01\.db$/);
		expect(damageIn(path)).toBe(3);
	});

	it('are replaced by a later copy from the same edit day', () => {
		const { clock, saveKalla, snapshots, snapshotDir } = setup();
		saveKalla(1);
		clock.now += 7 * HOUR;
		const first = snapshots.snapshotIfDue() as string;
		expect(damageIn(first)).toBe(1);

		// 2 PM the same day
		saveKalla(2);
		clock.now += 6 * HOUR;

		expect(snapshots.snapshotIfDue()).toBe(first);
		expect(damageIn(first)).toBe(2);
		expect(listSnapshots(snapshotDir)).toHaveLength(1);
	});

	it('are made at least every 24 hours if changes don\'t stop, across a restart', () => {
		const { clock, saveKalla, snapshots, createSnapshots } = setup();
		clock.now += 6 * HOUR;
		snapshots.snapshotIfDue();
		const start = clock.now;
		const copiedAfter: number[] = [];

		// A change and an hourly check, with a restart before each check
		for (let hour = 0; hour <= 50; hour++) {
			clock.now = start + (hour * HOUR);
			saveKalla(hour + 1);
			if (createSnapshots().snapshotIfDue()) {
				copiedAfter.push(hour);
			}
		}

		// The first change after a copy starts the next 24 hours
		expect(copiedAfter).toEqual([ 24, 49 ]);
	});

	it('are made straight away after migration 007, named for today', () => {
		const dir = mkdtempSync(join(tmpdir(), 'sync-steel-first-'));
		const db = openDatabase(join(dir, 'live.db'));
		migrate(db);

		// 10 PM on 30 November in New York, but already December in UTC
		const path = createSnapshotter({ db: db, dir: dir, keep: 3, keepWeekly: 2, now: () => Date.parse('2026-12-01T03:00:00Z') }).snapshotIfDue();

		expect(path).toMatch(/sync-steel-2026-11-30\.db$/);
		expect(createSnapshotter({ db: db, dir: dir, keep: 3, keepWeekly: 2, timeZone: 'UTC', now: () => Date.parse('2026-12-01T03:00:00Z') }).snapshotIfDue()).toBeNull();
	});

	it('never keep a failed or interrupted copy, or remove any others for it, so the next check retries', () => {
		const { clock, db, snapshots, snapshotDir } = setup();
		mkdirSync(snapshotDir, { recursive: true });
		const older = Array.from({ length: 14 }, (_, index) => `sync-steel-2026-11-${String(index + 8).padStart(2, '0')}.db`);
		older.forEach(name => writeFileSync(join(snapshotDir, name), name));
		// What a copy killed mid-write leaves behind
		writeFileSync(join(snapshotDir, 'sync-steel-2026-11-22.db.partial'), 'half a database');
		clock.now += 6 * HOUR;

		// SQLite refuses VACUUM inside a transaction, standing in for a disk error
		db.exec('BEGIN');
		expect(() => snapshots.snapshotIfDue()).toThrow();
		db.exec('ROLLBACK');
		expect(readdirSync(snapshotDir).sort()).toEqual(older);

		expect(snapshots.snapshotIfDue()).toMatch(/sync-steel-2026-11-22\.db$/);
		expect(listSnapshots(snapshotDir)).toEqual([ 'sync-steel-2026-11-08.db', 'sync-steel-2026-11-15.db', 'sync-steel-2026-11-20.db', 'sync-steel-2026-11-21.db', 'sync-steel-2026-11-22.db' ]);
	});

	it('are retried if a finished copy can\'t be put in place, without removing any others', () => {
		const { clock, db, saveKalla, snapshots, createSnapshots, snapshotDir } = setup();
		saveKalla(1);
		clock.now += 6 * HOUR;
		mkdirSync(snapshotDir, { recursive: true });
		const older = [ '01', '02', '03', '04', '05', '06' ].map(day => `sync-steel-2026-11-${day}.db`);
		older.forEach(name => writeFileSync(join(snapshotDir, name), name));
		// The rename can't replace a folder
		const blocked = join(snapshotDir, 'sync-steel-2026-11-22.db');
		mkdirSync(blocked);

		expect(() => snapshots.snapshotIfDue()).toThrow();
		expect(db.prepare('SELECT dirty_since FROM activity').get()?.dirty_since).not.toBeNull();
		expect(readdirSync(snapshotDir).sort()).toEqual([ ...older, 'sync-steel-2026-11-22.db' ]);

		rmdirSync(blocked);
		expect(damageIn(createSnapshots().snapshotIfDue() as string)).toBe(1);
	});

	it('are repeated after a crash between putting the copy in place and recording it', () => {
		const { clock, db, saveKalla, snapshots, createSnapshots } = setup();
		saveKalla(1);
		clock.now += 6 * HOUR;
		// The copy is in place, but recording it fails
		db.exec('CREATE TRIGGER crash BEFORE UPDATE ON activity WHEN NEW.dirty_since IS NULL BEGIN SELECT RAISE(ABORT, \'crash\'); END');
		expect(() => snapshots.snapshotIfDue()).toThrow('crash');
		db.exec('DROP TRIGGER crash');

		const path = createSnapshots().snapshotIfDue() as string;

		expect(path).toMatch(/sync-steel-2026-11-22\.db$/);
		expect(damageIn(path)).toBe(1);
		expect(createSnapshots().snapshotIfDue()).toBeNull();
	});

	it('are never removed by their own copy, even if older ones have later dates', () => {
		const { clock, snapshots, snapshotDir, logLines } = setup();
		mkdirSync(snapshotDir, { recursive: true });
		// Enough later copies to fill every place, including the weekly ones
		const later = [ '2026-11-29', '2026-12-06', '2026-12-14', '2026-12-15', '2026-12-16' ].map(day => `sync-steel-${day}.db`);
		[ 'sync-steel-2026-11-28.db', ...later ].forEach(name => writeFileSync(join(snapshotDir, name), name));
		clock.now += 6 * HOUR;

		const path = snapshots.snapshotIfDue() as string;

		expect(existsSync(path)).toBe(true);
		expect(listSnapshots(snapshotDir)).toEqual([ 'sync-steel-2026-11-22.db', ...later ]);
		expect(logLines).toEqual([ `Snapshot ${path}; removed sync-steel-2026-11-28.db` ]);
	});

	// The restore path: snapshot -> export-room.ts -> the GM's import endpoint
	it('can be turned into a room export that shows the data as it was', () => {
		const { clock, saveKalla, snapshots } = setup();
		saveKalla(5);
		clock.now += 6 * HOUR;
		const snapshot = snapshots.snapshotIfDue() as string;
		saveKalla(40);

		const result = spawnSync(process.execPath, [ 'src/tools/export-room.ts', snapshot, 'thursday group', '--base64' ], {
			cwd: new URL('..', import.meta.url),
			encoding: 'utf8'
		});
		const payload = JSON.parse(gunzipSync(Buffer.from(result.stdout, 'base64')).toString('utf8'));

		expect(result.status).toBe(0);
		expect(result.stderr).toContain('Exported room "Thursday group": 1 seats, 1 heroes, 0 homebrew');
		expect(payload).toMatchObject({ format: 'sync-steel-room-export', room: { name: 'Thursday group' } });
		expect(payload.heroes[0].data.state).toEqual({ staminaDamage: 5 });
	});
});

describe('the copy before a migration', () => {
	const latest = loadMigrations().length;

	const setupOld = (version: number) => {
		const dir = mkdtempSync(join(tmpdir(), 'sync-steel-before-'));
		const db = openDatabase(join(dir, 'live.db'));
		migrate(db, loadMigrations().slice(0, version));
		return { db: db, dir: join(dir, 'snapshots') };
	};

	it('is only needed for an existing database that\'s out of date', () => {
		const newer = setupOld(latest).db;
		newer.exec(`PRAGMA user_version = ${latest + 1}`);

		expect(pendingMigration(setupOld(0).db)).toBeNull();
		expect(pendingMigration(setupOld(1).db)).toEqual({ from: 1, to: latest });
		expect(pendingMigration(setupOld(latest).db)).toBeNull();
		expect(pendingMigration(newer)).toBeNull();
	});

	it('is the database at its old version, and only the newest is kept, apart from the snapshots', () => {
		const { db, dir } = setupOld(1);
		mkdirSync(dir);
		const addSnapshot = (day: string) => db.prepare('VACUUM INTO ?').run(join(dir, `sync-steel-${day}.db`));
		addSnapshot('2026-11-22');
		const first = copyBeforeMigration(db, dir);
		migrate(db, loadMigrations().slice(0, 2));
		const second = copyBeforeMigration(db, dir);
		migrate(db);

		createSnapshotter({ db: db, dir: dir, keep: 1, keepWeekly: 0, now: () => Date.parse('2026-11-23T12:00:00Z') }).snapshotIfDue();

		expect(first).toMatch(/before-migration-v1\.db$/);
		expect(getSchemaVersion(openDatabase(second))).toBe(2);
		expect(readdirSync(dir).filter(name => name.endsWith('.db')).sort()).toEqual([ 'before-migration-v2.db', 'sync-steel-2026-11-23.db' ]);
		expect(listSnapshots(dir)).toEqual([ 'sync-steel-2026-11-23.db' ]);
	});

	it('replaces an interrupted copy, and keeps the last good one if it fails', () => {
		const { db, dir } = setupOld(1);
		mkdirSync(dir);
		writeFileSync(join(dir, 'before-migration-v1.db.partial'), 'half a database');
		const path = copyBeforeMigration(db, dir);
		const good = readFileSync(path);

		db.exec('BEGIN');
		expect(() => copyBeforeMigration(db, dir)).toThrow();
		db.exec('ROLLBACK');

		expect(readFileSync(path).equals(good)).toBe(true);
		expect(readdirSync(dir)).toEqual([ 'before-migration-v1.db' ]);
	});
});

describe('withUpgradedCopy', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	// Temporary copies go in a folder of their own, so a test can check that it's empty afterwards
	const setupOld = () => {
		const dir = mkdtempSync(join(tmpdir(), 'sync-steel-upgrade-'));
		const temp = join(dir, 'temp');
		mkdirSync(temp);
		vi.stubEnv('TMPDIR', temp);
		const live = openDatabase(join(dir, 'live.db'));
		migrate(live, loadMigrations().slice(0, 1));
		live.exec('INSERT INTO rooms (id, name, join_code_hash, gm_key_hash, created_at, code_rotated_at) VALUES (\'room\', \'Thursday group\', \'code\', \'key\', \'x\', \'x\')');
		const old = join(dir, 'old.db');
		live.prepare('VACUUM INTO ?').run(old);
		return { live: live, livePath: join(dir, 'live.db'), old: old, temp: temp };
	};

	it('migrates a copy, leaving the file as it was and no copy behind', () => {
		const { old, temp } = setupOld();
		const before = readFileSync(old);

		const seen = withUpgradedCopy(old, db => ({ version: getSchemaVersion(db), copies: readdirSync(temp).length }));

		expect(seen).toEqual({ version: loadMigrations().length, copies: 1 });
		expect(readFileSync(old).equals(before)).toBe(true);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('leaves no copy behind when the work, or opening the file, fails', () => {
		const { old, temp } = setupOld();
		const notADatabase = `${old}.txt`;
		writeFileSync(notADatabase, 'not a database, but long enough for SQLite to read a header from it'.repeat(20));

		expect(() => withUpgradedCopy(old, () => {
			throw new Error('export failed');
		})).toThrow('export failed');
		expect(() => withUpgradedCopy(notADatabase, () => null)).toThrow('not a database');
		expect(readdirSync(temp)).toEqual([]);
	});

	it('includes changes a database in use still has in its -wal file', () => {
		const { live, livePath } = setupOld();
		live.exec('PRAGMA wal_autocheckpoint = 0');
		live.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		live.exec('UPDATE rooms SET name = \'Friday group\'');

		const name = withUpgradedCopy(livePath, db => db.prepare('SELECT name FROM rooms').get()?.name);

		expect(readFileSync(`${livePath}-wal`).length).toBeGreaterThan(0);
		expect(name).toBe('Friday group');
		expect(getSchemaVersion(live)).toBe(1);
	});

	it('lets export-room.ts read an old snapshot, and leaves no copy behind if no room matches', () => {
		const { old, temp } = setupOld();
		const run = (room: string) => spawnSync(process.execPath, [ 'src/tools/export-room.ts', old, room, '--base64' ], {
			cwd: new URL('..', import.meta.url),
			encoding: 'utf8',
			env: { ...process.env, TMPDIR: temp }
		});

		const exported = run('thursday group');
		const missing = run('sunday group');

		expect(exported.status).toBe(0);
		expect(JSON.parse(gunzipSync(Buffer.from(exported.stdout, 'base64')).toString('utf8')).room.name).toBe('Thursday group');
		expect(missing.status).toBe(1);
		expect(missing.stderr).toContain('No room matches');
		expect(readdirSync(temp)).toEqual([]);
	});
});
