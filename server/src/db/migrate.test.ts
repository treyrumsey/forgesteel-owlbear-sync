import { describe, expect, it } from 'vitest';
import { getSchemaVersion, loadMigrations, migrate } from './migrate.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from './database.ts';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

describe('migrate', () => {
	it('applies every migration to a new database once', () => {
		const db = openDatabase(':memory:');

		const first = migrate(db);
		const second = migrate(db);

		expect(first).toEqual(loadMigrations().map(migration => migration.name));
		expect(second).toEqual([]);
		expect(getSchemaVersion(db)).toBe(loadMigrations().length);
	});

	it('leaves existing heroes and history as they were when it adds compact history', () => {
		const db = openDatabase(':memory:');
		migrate(db, loadMigrations().slice(0, 4));
		db.exec(`
			INSERT INTO rooms (id, name, join_code_hash, gm_key_hash, created_at, code_rotated_at) VALUES ('room', 'Room', 'a', 'b', 'x', 'x');
			INSERT INTO seats (id, room_id, name, created_at) VALUES ('seat', 'room', 'Alice', 'x');
			INSERT INTO heroes (room_id, id, seat_id, data, hash, rev, created_rev, updated_at) VALUES ('room', 'kalla', 'seat', '{}', 'h', 2, 1, 'x');
			INSERT INTO hero_revisions (room_id, hero_id, rev, data, hash, source, created_at) VALUES ('room', 'kalla', 1, x'01', 'h1', 'device', 'x'), ('room', 'kalla', 2, x'02', 'h', 'device', 'x');
			INSERT INTO hero_session_writes (room_id, hero_id, sid, rev, updated_at, data) VALUES ('room', 'kalla', 's1', 2, 'x', x'03'), ('room', 'kalla', 's2', 1, 'x', NULL);
		`);
		const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
		const [ heroes, revisions, writes ] = [ rows('heroes'), rows('hero_revisions'), rows('hero_session_writes') ];

		migrate(db, loadMigrations().slice(0, 5));

		expect(rows('heroes')).toEqual(heroes);
		expect(rows('hero_revisions')).toEqual(revisions.map(row => ({ ...row, body_hash: null })));
		expect(rows('hero_session_writes')).toEqual(writes.map(row => ({ ...row, body_hash: null, data_hash: null })));
		expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});

	it('leaves existing history as it was when it adds restore points', () => {
		const db = openDatabase(':memory:');
		migrate(db, loadMigrations().slice(0, 5));
		db.exec(`
			INSERT INTO rooms (id, name, join_code_hash, gm_key_hash, created_at, code_rotated_at) VALUES ('room', 'Room', 'a', 'b', 'x', 'x');
			INSERT INTO seats (id, room_id, name, created_at) VALUES ('seat', 'room', 'Alice', 'x');
			INSERT INTO heroes (room_id, id, seat_id, data, hash, rev, created_rev, updated_at) VALUES ('room', 'kalla', 'seat', '{}', 'h', 2, 1, 'x');
			INSERT INTO hero_bodies (room_id, hero_id, hash, data) VALUES ('room', 'kalla', 'b', x'04');
			INSERT INTO hero_revisions (room_id, hero_id, rev, data, hash, source, created_at, body_hash) VALUES ('room', 'kalla', 1, x'01', 'h1', 'device', 'x', NULL), ('room', 'kalla', 2, x'02', 'h', 'device', 'x', 'b');
		`);
		const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
		const [ heroes, revisions, bodies ] = [ rows('heroes'), rows('hero_revisions'), rows('hero_bodies') ];

		migrate(db, loadMigrations().slice(0, 6));

		expect(rows('heroes')).toEqual(heroes);
		expect(rows('hero_bodies')).toEqual(bodies);
		expect(rows('hero_revisions')).toEqual(revisions.map(row => ({ ...row, edit_day: null, restore_point_for: null })));
		expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});

	it('refuses a database from a newer server', () => {
		const db = openDatabase(':memory:');
		db.exec('PRAGMA user_version = 999');

		expect(() => migrate(db)).toThrow('newer than this server');
	});

	it('rolls back a failing migration and leaves the version unchanged', () => {
		const db = openDatabase(':memory:');
		const migrations = [
			{ version: 1, name: '001-good.sql', sql: 'CREATE TABLE a (id INTEGER) STRICT;' },
			{ version: 2, name: '002-bad.sql', sql: 'CREATE TABLE b (id INTEGER) STRICT; NOT SQL;' }
		];

		expect(() => migrate(db, migrations)).toThrow();
		expect(getSchemaVersion(db)).toBe(1);
		expect(db.prepare('SELECT name FROM sqlite_master WHERE name = \'b\'').get()).toBeUndefined();
	});

	it('requires migration numbers to start at 1 with no gaps', () => {
		const dir = mkdtempSync(join(tmpdir(), 'sync-steel-migrations-'));
		writeFileSync(join(dir, '001-first.sql'), 'SELECT 1;');
		writeFileSync(join(dir, '003-third.sql'), 'SELECT 1;');

		expect(() => loadMigrations(pathToFileURL(`${dir}/`))).toThrow('should be version 2');
	});
});
