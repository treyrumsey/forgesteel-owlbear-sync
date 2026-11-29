import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyBeforeMigration, createSnapshotter, listSnapshots, pendingMigration, withUpgradedCopy } from './snapshots.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
	const snapshots = createSnapshotter({ db: db, dir: join(dir, 'snapshots'), keep: 2, now: () => clock.now });
	return { dir: dir, db: db, clock: clock, saveKalla: saveKalla, snapshots: snapshots };
};

describe('database snapshots', () => {
	it('take one copy per day and keep only the newest', () => {
		const { clock, snapshots } = setup();

		const first = snapshots.snapshotIfDue();
		const sameDay = snapshots.snapshotIfDue();
		clock.now += DAY;
		snapshots.snapshotIfDue();
		clock.now += DAY;
		const third = snapshots.snapshotIfDue();

		expect(first).toMatch(/sync-steel-2026-11-22\.db$/);
		expect(sameDay).toBeNull();
		expect(existsSync(first as string)).toBe(false);
		expect(third).toMatch(/sync-steel-2026-11-24\.db$/);
	});

	it('never keep a failed or interrupted copy as the day\'s snapshot, so the next check retries', () => {
		const { dir, db, snapshots } = setup();
		const snapshotDir = join(dir, 'snapshots');
		mkdirSync(snapshotDir, { recursive: true });
		// What a copy killed mid-write leaves behind
		writeFileSync(join(snapshotDir, 'sync-steel-2026-11-22.db.partial'), 'half a database');

		// SQLite refuses VACUUM inside a transaction, standing in for a disk error
		db.exec('BEGIN');
		expect(() => snapshots.snapshotIfDue()).toThrow();
		db.exec('ROLLBACK');
		expect(listSnapshots(snapshotDir)).toEqual([]);

		const retried = snapshots.snapshotIfDue();

		expect(retried).toMatch(/sync-steel-2026-11-22\.db$/);
		expect(readdirSync(snapshotDir)).toEqual([ 'sync-steel-2026-11-22.db' ]);
	});

	// The restore path: snapshot -> export-room.ts -> the GM's import endpoint
	it('can be turned into a room export that shows the data as it was', () => {
		const { saveKalla, snapshots } = setup();
		saveKalla(5);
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
		createSnapshotter({ db: db, dir: dir, keep: 1, now: () => Date.parse('2026-11-22T12:00:00Z') }).snapshotIfDue();
		const first = copyBeforeMigration(db, dir);
		migrate(db, loadMigrations().slice(0, 2));

		const second = copyBeforeMigration(db, dir);
		createSnapshotter({ db: db, dir: dir, keep: 1, now: () => Date.parse('2026-11-23T12:00:00Z') }).snapshotIfDue();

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
