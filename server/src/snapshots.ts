import { type ActivityRow, createActivityStore } from './store/activity.ts';
import { DEFAULT_EDIT_DAY_TIME_ZONE, localDate } from './edit-days.ts';
import { type Migration, getSchemaVersion, loadMigrations, migrate } from './db/migrate.ts';
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openDatabase } from './db/database.ts';
import { tmpdir } from 'node:os';

// Copies of the whole database on the same volume, for rolling back a bad change to everything. One is made
// after play on each edit day (edit-days.ts), and a few of those are kept longer as weekly copies. They don't
// survive losing the volume: the GM export is the copy outside Railway.

export interface SnapshotOptions {
	db: DatabaseSync;
	dir: string;
	// How many of the newest copies to keep, and then how many earlier weeks to keep one from
	keep: number;
	keepWeekly: number;
	timeZone?: string;
	now?: () => number;
	log?: (line: string) => void;
}

const SNAPSHOT_FILE = /^sync-steel-(\d{4}-\d{2}-\d{2})\.db$/;
const BEFORE_MIGRATION_FILE = /^before-migration-v\d+\.db$/;
const PARTIAL_SUFFIX = '.partial';
const HOUR_MS = 60 * 60 * 1000;
const CHECK_INTERVAL_MS = HOUR_MS;
const QUIET_MS = 6 * HOUR_MS;
const MAX_WAIT_MS = 24 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

export const listSnapshots = (dir: string) => {
	try {
		return readdirSync(dir).filter(name => SNAPSHOT_FILE.test(name)).sort();
	} catch {
		return [];
	}
};

// A snapshot keeps the schema it was taken with, but the server's queries need the current one. This runs
// `work` on a temporary copy that's been migrated, and never changes the file itself. VACUUM INTO rather
// than a file copy, because a database that's in use can have its latest changes in its -wal file.
export const withUpgradedCopy = <T>(path: string, work: (db: DatabaseSync) => T): T => {
	const dir = mkdtempSync(join(tmpdir(), 'sync-steel-upgraded-'));
	try {
		const copy = join(dir, 'copy.db');
		const source = new DatabaseSync(path, { readOnly: true });
		try {
			source.prepare('VACUUM INTO ?').run(copy);
		} finally {
			source.close();
		}

		const db = openDatabase(copy);
		try {
			migrate(db);
			return work(db);
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

// Writes a copy of the database under a temporary name, and renames it once it's complete and on disk, so an
// interrupted copy is never mistaken for a real one
const writeCopy = (db: DatabaseSync, path: string) => {
	const partial = `${path}${PARTIAL_SUFFIX}`;
	rmSync(partial, { force: true });
	try {
		// VACUUM INTO writes a consistent, compacted copy while the database stays in use
		db.prepare('VACUUM INTO ?').run(partial);
		const fd = openSync(partial, 'r+');
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(partial, path);
	} catch (error) {
		rmSync(partial, { force: true });
		throw error;
	}
};

// Null for a new database, or one that's up to date (or newer, which migrate() refuses)
export const pendingMigration = (db: DatabaseSync, migrations: Migration[] = loadMigrations()) => {
	const version = getSchemaVersion(db);
	const latest = migrations.at(-1)?.version ?? 0;
	return (version > 0) && (version < latest) ? { from: version, to: latest } : null;
};

// The database as it was before a migration, for going back to the build from before it (railway.md). It's
// named for the schema version it holds, and only the newest is kept. It isn't listed or removed with the
// snapshots. If this throws, don't migrate.
export const copyBeforeMigration = (db: DatabaseSync, dir: string) => {
	mkdirSync(dir, { recursive: true });
	const name = `before-migration-v${getSchemaVersion(db)}.db`;
	const path = join(dir, name);
	writeCopy(db, path);
	readdirSync(dir)
		.filter(file => BEFORE_MIGRATION_FILE.test(file) && (file !== name))
		.forEach(file => rmSync(join(dir, file), { force: true }));
	return path;
};

// Changes are copied once play has stopped for 6 hours, or after 24 hours if it hasn't. Right after migration
// 007 there are changes, but no time for them, so they're copied straight away.
export const isCopyDue = (activity: ActivityRow, now: number) => {
	if (activity.dirty_since === null) {
		return false;
	}
	return (activity.changed_at === null)
		|| (now - Date.parse(activity.changed_at) >= QUIET_MS)
		|| (now - Date.parse(activity.dirty_since) >= MAX_WAIT_MS);
};

// ISO weeks start on Monday, so a week's Monday identifies it, including across a new year
const mondayOf = (day: string) => {
	const at = Date.parse(day);
	return at - (((new Date(at).getUTCDay() + 6) % 7) * DAY_MS);
};

// Which days' copies to keep, newest first: the newest few, and then the newest from each of the latest earlier
// weeks. Any others from the newest copy's week are left out, so a weekly copy is always from an earlier week.
export const chooseSnapshots = (days: string[], keep: number, keepWeekly: number) => {
	const newestFirst = [ ...days ].sort().reverse();
	const newest = newestFirst.slice(0, keep);
	const weekly = new Map<number, string>();
	newestFirst.slice(keep)
		.filter(day => mondayOf(day) !== mondayOf(newestFirst[0]))
		.forEach(day => {
			if (!weekly.has(mondayOf(day))) {
				weekly.set(mondayOf(day), day);
			}
		});
	return [ ...newest, ...[ ...weekly.values() ].slice(0, keepWeekly) ];
};

const fileFor = (day: string) => `sync-steel-${day}.db`;

const dayOf = (file: string) => SNAPSHOT_FILE.exec(file)?.[1] ?? '';

export const createSnapshotter = (options: SnapshotOptions) => {
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => undefined);
	const timeZone = options.timeZone ?? DEFAULT_EDIT_DAY_TIME_ZONE;
	const activity = createActivityStore(options.db, now, timeZone);

	// Copies the database if it's due, replacing any earlier copy from the same edit day. The changes count as
	// copied only once the copy is in place, so if it fails or is interrupted at any point, the next check
	// repeats it. Copies that are no longer needed are removed last, so a failed one never removes any.
	const snapshotIfDue = () => {
		const current = activity.get();
		mkdirSync(options.dir, { recursive: true });
		readdirSync(options.dir)
			.filter(file => file.endsWith(PARTIAL_SUFFIX))
			.forEach(file => rmSync(join(options.dir, file), { force: true }));
		if (!isCopyDue(current, now())) {
			return null;
		}

		const name = fileFor(current.edit_day ?? localDate(now(), timeZone));
		const path = join(options.dir, name);
		writeCopy(options.db, path);
		activity.markCopied();

		// Older daily copies are named for UTC dates, so one can seem newer than the copy just made
		const copies = listSnapshots(options.dir);
		const kept = chooseSnapshots(copies.map(dayOf), options.keep, options.keepWeekly).map(fileFor);
		const removed = copies.filter(file => (file !== name) && !kept.includes(file));
		removed.forEach(old => rmSync(join(options.dir, old), { force: true }));
		log(`Snapshot ${path}${removed.length > 0 ? `; removed ${removed.join(', ')}` : ''}`);
		return path;
	};

	const run = () => {
		try {
			snapshotIfDue();
		} catch (error) {
			log(`  error: snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	return {
		snapshotIfDue: snapshotIfDue,
		start: () => {
			run();
			const timer = setInterval(run, CHECK_INTERVAL_MS);
			timer.unref();
			return () => clearInterval(timer);
		}
	};
};
