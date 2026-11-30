import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { getSchemaVersion, loadMigrations, migrate } from './db/migrate.ts';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { openDatabase } from './db/database.ts';
import { tmpdir } from 'node:os';

// Runs the entry point the way Railway will (plain `node src/main.ts`), which checks that
// the server code only uses TypeScript syntax Node's type stripping supports.
describe('node src/main.ts', () => {
	it('migrates a new database file, seeds the dev room, serves /healthz and stops cleanly on SIGTERM', async () => {
		const databasePath = join(mkdtempSync(join(tmpdir(), 'sync-steel-main-')), 'main.db');
		const child = spawn(process.execPath, [ 'src/main.ts' ], {
			cwd: new URL('..', import.meta.url),
			env: { ...process.env, PORT: '0', DATABASE_PATH: databasePath, DEV_SEED: '1', NODE_ENV: 'development' }
		});

		let output = '';
		const port = await new Promise<number>((resolve, reject) => {
			child.stdout.on('data', (chunk: Buffer) => {
				output += chunk.toString();
				const match = /listening on http:\/\/localhost:(\d+)/.exec(output);
				if (match) {
					resolve(Number(match[1]));
				}
			});
			child.stderr.on('data', (chunk: Buffer) => output += chunk.toString());
			child.on('exit', code => reject(new Error(`exited with ${code}: ${output}`)));
		});

		const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
		const connect = await fetch(`http://127.0.0.1:${port}/connect`, { method: 'POST', headers: { Authorization: 'Bearer dev-token' } });

		const exitCode = new Promise(resolve => child.on('exit', resolve));
		child.kill('SIGTERM');

		expect(health.version).toMatch(/^1\./);
		expect(connect.status).toBe(200);
		expect(output).toContain('applied 001-initial.sql');
		expect(output).toContain('Dev room device tokens');
		expect(await exitCode).toBe(0);
	});

	describe('with a database that\'s out of date', () => {
		const latest = loadMigrations().length;

		const run = (env: Record<string, string>) => {
			const dir = mkdtempSync(join(tmpdir(), 'sync-steel-main-old-'));
			const path = join(dir, 'main.db');
			const old = openDatabase(path);
			migrate(old, loadMigrations().slice(0, -1));
			old.close();
			writeFileSync(join(dir, 'a-file'), '');
			const result = spawnSync(process.execPath, [ 'src/main.ts' ], {
				cwd: new URL('..', import.meta.url),
				encoding: 'utf8',
				// Listening on this port fails, which stops the server after the migration
				env: { ...process.env, PORT: '70000', DATABASE_PATH: path, NODE_ENV: 'development', SNAPSHOT_DIR: join(dir, env.SNAPSHOT_DIR ?? 'copies'), SNAPSHOT_KEEP: env.SNAPSHOT_KEEP ?? '' }
			});
			const versionOf = (file: string) => {
				const db = openDatabase(file);
				const version = getSchemaVersion(db);
				db.close();
				return version;
			};
			return { result: result, dir: dir, version: versionOf(path), versionOf: versionOf };
		};

		it('copies it before migrating it', () => {
			const { result, dir, version, versionOf } = run({});

			expect(result.stdout).toContain(`before-migration-v${latest - 1}.db before migrating it`);
			expect(version).toBe(latest);
			expect(versionOf(join(dir, 'copies', `before-migration-v${latest - 1}.db`))).toBe(latest - 1);
		});

		it('stops without migrating it if it can\'t be copied', () => {
			const { result, version } = run({ SNAPSHOT_DIR: 'a-file/copies' });

			expect(result.status).toBe(1);
			expect(result.stderr).toContain(`The database wasn't migrated from version ${latest - 1} to ${latest}, because it couldn't be copied first: `);
			expect(result.stdout).not.toContain('applied');
			expect(version).toBe(latest - 1);
		});

		it('warns and migrates it without a copy when snapshots are off', () => {
			const { result, dir, version } = run({ SNAPSHOT_KEEP: '0' });

			expect(result.stderr).toContain('Warning: snapshots are off, so the database isn\'t being copied');
			expect(version).toBe(latest);
			expect(existsSync(join(dir, 'copies'))).toBe(false);
		});
	});
});
