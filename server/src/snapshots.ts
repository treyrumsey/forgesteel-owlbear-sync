import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { migrate } from './db/migrate.ts';
import { openDatabase } from './db/database.ts';
import { tmpdir } from 'node:os';

// Daily copies of the whole database on the same volume, for rolling back a bad change to everything.
// They don't survive losing the volume: the GM export is the copy outside Railway.

export interface SnapshotOptions {
	db: DatabaseSync;
	dir: string;
	keep: number;
	now?: () => number;
	log?: (line: string) => void;
}

const SNAPSHOT_FILE = /^sync-steel-(\d{4}-\d{2}-\d{2})\.db$/;
const PARTIAL_SUFFIX = '.partial';
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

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

export const createSnapshotter = (options: SnapshotOptions) => {
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => undefined);

	// At most one snapshot per UTC day, named for that day; older ones beyond `keep` are removed.
	// The copy is written under a temporary name and renamed once it's complete and on disk,
	// so an interrupted copy is never mistaken for that day's snapshot, and the next check retries.
	const snapshotIfDue = () => {
		const name = `sync-steel-${new Date(now()).toISOString().slice(0, 10)}.db`;
		mkdirSync(options.dir, { recursive: true });
		readdirSync(options.dir)
			.filter(file => file.endsWith(PARTIAL_SUFFIX))
			.forEach(file => rmSync(join(options.dir, file), { force: true }));
		if (listSnapshots(options.dir).includes(name)) {
			return null;
		}

		const path = join(options.dir, name);
		const partial = `${path}${PARTIAL_SUFFIX}`;
		try {
			// VACUUM INTO writes a consistent, compacted copy while the database stays in use
			options.db.prepare('VACUUM INTO ?').run(partial);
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

		const removed = listSnapshots(options.dir).slice(0, -options.keep);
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
