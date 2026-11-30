import { copyBeforeMigration, createSnapshotter, pendingMigration } from './snapshots.ts';
import { createApp, listen } from './app.ts';
import { loadConfig } from './config.ts';
import { loadSummaryTools } from './summary.ts';
import { migrate } from './db/migrate.ts';
import { openDatabase } from './db/database.ts';
import { seedDevRoom } from './dev-seed.ts';

// Run with: node src/main.ts (Node 26 runs TypeScript directly)

const writeLine = (line: string) => {
	process.stdout.write(`${line}\n`);
};

const stop = (message: string) => {
	process.stderr.write(`${message}\n`);
	process.exit(1);
};

let loaded: ReturnType<typeof loadConfig>;
try {
	loaded = loadConfig(process.env);
} catch (error) {
	stop(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
	throw error;
}
const { config, warnings } = loaded;
warnings.forEach(warning => process.stderr.write(`Warning: ${warning}\n`));

const db = openDatabase(config.databasePath);
const pending = pendingMigration(db);
if (pending && config.snapshotDir) {
	try {
		writeLine(`Copied the database to ${copyBeforeMigration(db, config.snapshotDir)} before migrating it`);
	} catch (error) {
		stop(`The database wasn't migrated from version ${pending.from} to ${pending.to}, because it couldn't be copied first: ${error instanceof Error ? error.message : String(error)}`);
	}
} else if (pending) {
	process.stderr.write(`Warning: snapshots are off, so the database isn't being copied before it's migrated from version ${pending.from} to ${pending.to}\n`);
}
const applied = migrate(db);
writeLine(`Database ${config.databasePath}${applied.length > 0 ? `; applied ${applied.join(', ')}` : ''}`);

const summaries = await loadSummaryTools(config.summaryModule);
if (!summaries) {
	if (config.production) {
		stop(`The hero summary bundle is missing at ${config.summaryModule}. server/Dockerfile builds it.`);
	}
	process.stderr.write(`Warning: no hero summary bundle at ${config.summaryModule}, so the Owlbear extension can't connect. Build it from the repository root with: npx vite build --config vite.sync-steel-summary.config.ts\n`);
}

const { app, services, hub } = createApp({
	db: db,
	corsOrigins: config.corsOrigins,
	secrets: { jwt: config.jwtSecret, jwtRefresh: config.jwtRefreshSecret, tokenHash: config.tokenHashKey },
	accessTokenTtlSeconds: config.accessTokenTtlSeconds,
	refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
	maxRooms: config.maxRooms,
	trustProxy: config.trustProxy,
	revisionKeepLast: config.revisionKeepLast,
	revisionDailyDays: config.revisionDailyDays,
	editDayTimeZone: config.editDayTimeZone,
	snapshotDir: config.snapshotDir,
	summaries: summaries,
	log: writeLine
});

if (config.devSeed) {
	seedDevRoom(services).forEach(writeLine);
}

const stopSnapshots = config.snapshotDir
	? createSnapshotter({
		db: db,
		dir: config.snapshotDir,
		keep: config.snapshotKeep,
		keepWeekly: config.snapshotKeepWeekly,
		timeZone: config.editDayTimeZone,
		log: writeLine
	}).start()
	: () => undefined;

const { server, port } = await listen(app, config.port);
writeLine(`Sync Steel server listening on http://localhost:${port}`);
writeLine(`CORS origins: ${config.corsOrigins.join(', ')}`);

const shutdown = () => {
	stopSnapshots();
	hub.close();
	server.close(() => {
		db.close();
		process.exit(0);
	});
	server.closeAllConnections();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
