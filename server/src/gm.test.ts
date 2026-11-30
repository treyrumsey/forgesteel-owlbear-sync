import { type TestServer, startTestServer } from './test-support.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadMigrations, migrate } from './db/migrate.ts';
import { createSnapshotter } from './snapshots.ts';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { openDatabase } from './db/database.ts';
import { tmpdir } from 'node:os';

let t: TestServer;
let room: Awaited<ReturnType<TestServer['createRoom']>>;
let gm: string;

beforeEach(async () => {
	t = await startTestServer();
	room = await t.createRoom('Thursday group');
	gm = (await t.connect(room.deviceToken)).access_token;
});

afterEach(async () => {
	await t.close();
});

const player = async (name: string) => {
	const joined = await t.join({ code: room.joinCode, newSeatName: name });
	return { seat: joined.seat, deviceToken: joined.deviceToken, access: (await t.connect(joined.deviceToken)).access_token };
};

const exportRoom = async (token: string) => {
	const response = await t.call('/gm/export', token);
	return { response: response, bytes: Buffer.from(await response.arrayBuffer()) };
};

describe('GM endpoints', () => {
	it('are for the GM seat only', async () => {
		const alice = await player('Alice');

		expect((await t.call('/gm/room', alice.access)).status).toBe(403);
		expect((await t.call('/gm/export', alice.access)).status).toBe(403);
	});

	it('list the room\'s seats with their devices and heroes', async () => {
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla' });

		const info = await (await t.call('/gm/room', gm)).json();

		expect(info.room).toMatchObject({ name: 'Thursday group', lastExportAt: null });
		expect(info.seats).toMatchObject([
			{ name: 'GM', isGm: true, devices: [ { label: 'GM laptop', current: true } ], heroes: [] },
			{ name: 'Alice', isGm: false, devices: [ { label: 'Phone', current: false } ], heroes: [ { id: 'kalla', name: 'Kalla', rev: 1 } ] }
		]);
	});

	it('rotate the join code without signing out devices that already joined', async () => {
		const alice = await player('Alice');

		const { joinCode } = await (await t.post('/gm/join-code', {}, gm)).json();

		expect((await t.post('/join/lookup', { code: room.joinCode })).status).toBe(404);
		expect((await t.post('/join/lookup', { code: joinCode })).status).toBe(200);
		expect((await t.call('/connect', alice.deviceToken, { method: 'POST' })).status).toBe(200);
	});

	it('rename a seat, refusing a name another seat has', async () => {
		const alice = await player('Alice');
		await player('Bob');

		const renamed = await t.call(`/gm/seats/${alice.seat.id}`, gm, { method: 'PATCH', body: JSON.stringify({ name: 'Alicia' }) });
		const clash = await t.call(`/gm/seats/${alice.seat.id}`, gm, { method: 'PATCH', body: JSON.stringify({ name: 'bob' }) });

		expect(await renamed.json()).toEqual({ id: alice.seat.id, name: 'Alicia', isGm: false });
		expect(clash.status).toBe(409);
	});

	it('list a hero\'s revisions and restore an old one as a new revision', async () => {
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 0 } });
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 30 } });

		const revisions = await (await t.call('/gm/heroes/kalla/revisions', gm)).json();
		const restored = await (await t.post('/gm/heroes/kalla/restore', { rev: 1 }, gm)).json();
		const hero = await (await t.call('/data/forgesteel-heroes/kalla', alice.access)).json();

		expect(revisions.data.map((r: { rev: number, current: boolean }) => [ r.rev, r.current ])).toEqual([ [ 2, true ], [ 1, false ] ]);
		expect(restored).toEqual({ rev: 3, changed: true });
		expect(hero.data).toEqual({ id: 'kalla', name: 'Kalla', state: { staminaDamage: 0 }, _syncSteel: { rev: 3 } });
	});

	it('say when a revision is damaged, rather than missing, and don\'t restore it', async () => {
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 0 } });
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 30 } });
		t.db.exec('UPDATE hero_revisions SET data = x\'00\' WHERE rev = 1');

		const shown = await t.call('/gm/heroes/kalla/revisions/1', gm);
		const restored = await t.post('/gm/heroes/kalla/restore', { rev: 1 }, gm);
		const missing = await t.post('/gm/heroes/kalla/restore', { rev: 9 }, gm);
		const hero = await (await t.call('/data/forgesteel-heroes/kalla', alice.access)).json();

		const damaged = { message: 'That revision is damaged, so it can\'t be shown or restored. Choose another one.' };
		expect([ shown.status, await shown.json() ]).toEqual([ 409, damaged ]);
		expect([ restored.status, await restored.json() ]).toEqual([ 409, damaged ]);
		expect(missing.status).toBe(404);
		expect(hero.data).toMatchObject({ state: { staminaDamage: 30 }, _syncSteel: { rev: 2 } });
	});

	it('show which revisions are restore points, and restore one', async () => {
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 0 } });
		t.clock.now += 24 * 60 * 60 * 1000;
		const access = (await t.connect(alice.deviceToken)).access_token;
		const gmAccess = (await t.connect(room.deviceToken)).access_token;
		await t.putHero(access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 30 }, _syncSteel: { rev: 1 } });

		const revisions = await (await t.call('/gm/heroes/kalla/revisions', gmAccess)).json();
		const restored = await (await t.post('/gm/heroes/kalla/restore', { rev: 1 }, gmAccess)).json();

		expect(revisions.data.map((r: { rev: number, restorePointFor: string | null }) => [ r.rev, r.restorePointFor ])).toEqual([ [ 2, null ], [ 1, '2026-11-23' ] ]);
		expect(restored).toEqual({ rev: 3, changed: true });
	});

	describe('with a rejected save', () => {
		let alice: Awaited<ReturnType<typeof player>>;
		const events: { type: string, source?: string }[] = [];

		beforeEach(async () => {
			alice = await player('Alice');
			await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 0 } });
			await t.putHero(alice.access, { id: 'vex', name: 'Vex' });
			const seat = t.services.rooms.getSeat(alice.seat.id)!;
			t.services.heroes.keepRejected({ roomId: room.room.id, heroId: 'kalla', seatId: seat.id, deviceId: 'phone', data: { id: 'kalla', name: 'Kalla', state: { staminaDamage: 12 } }, reason: 'missing' });
			events.length = 0;
			t.services.events.on(event => events.push(event));
		});

		it('list it, show it, and restore it as a new revision that\'s audited and sent to devices', async () => {
			const list = await (await t.call('/gm/heroes/kalla/rejected', gm)).json();
			const none = await (await t.call('/gm/heroes/vex/rejected', gm)).json();
			const shown = await (await t.call('/gm/heroes/kalla/rejected/1', gm)).json();
			const restored = await (await t.post('/gm/heroes/kalla/restore', { rejectedId: 1 }, gm)).json();
			const audit = await (await t.call('/gm/audit?limit=1', gm)).json();
			const hero = await (await t.call('/data/forgesteel-heroes/kalla', alice.access)).json();

			expect(list).toEqual({ data: [ { id: 1, reason: 'missing', seatId: alice.seat.id, deviceId: 'phone', createdAt: '2026-11-22T12:00:00.000Z' } ] });
			expect(none).toEqual({ data: [] });
			expect(shown).toEqual({ data: { id: 'kalla', name: 'Kalla', state: { staminaDamage: 12 } } });
			expect(restored).toEqual({ rev: 2, changed: true });
			expect(audit.data[0]).toMatchObject({ action: 'hero.restored', detail: { heroId: 'kalla', fromRejectedId: 1, rev: 2 } });
			expect(hero.data.state).toEqual({ staminaDamage: 12 });
			expect(events).toEqual([ expect.objectContaining({ type: 'hero.changed', heroId: 'kalla', source: 'restore' }) ]);
		});

		it('refuse one from another hero or room, or one that\'s damaged', async () => {
			const other = await t.createRoom('Friday group');
			const otherGm = (await t.connect(other.deviceToken)).access_token;
			await t.putHero(otherGm, { id: 'kalla', name: 'Their Kalla' });
			const tryAll = async (heroId: string, token: string) => [
				(await t.call(`/gm/heroes/${heroId}/rejected/1`, token)).status,
				(await t.post(`/gm/heroes/${heroId}/restore`, { rejectedId: 1 }, token)).status
			];

			expect(await tryAll('vex', gm)).toEqual([ 404, 404 ]);
			expect(await tryAll('kalla', otherGm)).toEqual([ 404, 404 ]);
			expect(await (await t.call('/gm/heroes/kalla/rejected', otherGm)).json()).toEqual({ data: [] });
			expect(await tryAll('kalla', alice.access)).toEqual([ 403, 403 ]);
			expect((await t.call('/gm/heroes/kalla/rejected', alice.access)).status).toBe(403);
			expect((await t.call('/gm/heroes/nobody/rejected', gm)).status).toBe(404);
			t.db.exec('UPDATE hero_rejected_saves SET data = x\'00\'');
			expect(await tryAll('kalla', gm)).toEqual([ 409, 409 ]);
			expect((await (await t.call('/data/forgesteel-heroes/kalla', gm)).json()).data._syncSteel.rev).toBe(1);
		});

		it.each([
			[ 'both a revision and a rejected save', { rev: 1, rejectedId: 1 }, 400 ],
			[ 'neither, for a hero that isn\'t deleted', {}, 400 ],
			[ 'a rejected save id that isn\'t a number', { rejectedId: '1' }, 404 ],
			[ 'a rejected save that isn\'t there', { rejectedId: 9 }, 404 ]
		])('refuse to restore %s', async (_name, body, status) => {
			expect((await t.post('/gm/heroes/kalla/restore', body, gm)).status).toBe(status);
			expect((await (await t.call('/data/forgesteel-heroes/kalla', gm)).json()).data._syncSteel.rev).toBe(1);
		});
	});

	it('bring back a deleted hero', async () => {
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla' });
		await t.call('/data/forgesteel-heroes/kalla', alice.access, { method: 'DELETE' });

		const deleted = await (await t.call('/gm/heroes/deleted', gm)).json();
		const restored = await (await t.post('/gm/heroes/kalla/restore', {}, gm)).json();
		const list = await (await t.call('/data/forgesteel-heroes?fields=name', alice.access)).json();

		expect(deleted.data).toMatchObject([ { id: 'kalla', name: 'Kalla', seatId: alice.seat.id } ]);
		expect(restored).toEqual({ rev: 2, changed: true });
		expect(list.data).toEqual([ { id: 'kalla', name: 'Kalla' } ]);
	});

	it('keep an audit log of room changes', async () => {
		await player('Alice');
		await t.post('/gm/join-code', {}, gm);

		const audit = await (await t.call('/gm/audit', gm)).json();

		expect(audit.data.map((entry: { action: string }) => entry.action)).toEqual([ 'room.code-rotated', 'device.joined', 'room.created' ]);
	});
});

describe('GM export and import', () => {
	const seedRoom = async () => {
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 3 } });
		await t.putHero(alice.access, { id: 'gone', name: 'Gone' });
		await t.call('/data/forgesteel-heroes/gone', alice.access, { method: 'DELETE' });
		await t.putHero(gm, { id: 'npc', name: 'Captain' });
		await t.call('/data/forgesteel-homebrew-settings/hb', alice.access, { method: 'PUT', body: JSON.stringify({ id: 'hb', name: 'House rules' }) });
		await t.call('/data/forgesteel-session', gm, { method: 'PUT', body: JSON.stringify({ id: 'session-1' }) });
		await t.call('/data/forgesteel-hidden-setting-ids', alice.access, { method: 'PUT', body: JSON.stringify([ 'orden' ]) });
		return alice;
	};

	it('download the whole room as gzipped JSON, without secrets', async () => {
		await seedRoom();

		const { response, bytes } = await exportRoom(gm);
		const text = gunzipSync(bytes).toString('utf8');
		const payload = JSON.parse(text);
		const info = await (await t.call('/gm/room', gm)).json();

		expect(response.headers.get('content-type')).toBe('application/gzip');
		expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="sync-steel-thursday-group-\d{4}-\d{2}-\d{2}\.json\.gz"$/);
		expect(payload).toMatchObject({ format: 'sync-steel-room-export', version: 1, room: { name: 'Thursday group' } });
		expect(payload.seats).toMatchObject([ { name: 'GM', isGm: true, session: { id: 'session-1' } }, { name: 'Alice', hiddenSettingIds: [ 'orden' ] } ]);
		expect(payload.heroes.map((h: { id: string, deleted: boolean }) => [ h.id, h.deleted ])).toEqual([ [ 'kalla', false ], [ 'gone', true ], [ 'npc', false ] ]);
		expect(payload.homebrew).toMatchObject([ { id: 'hb', data: { name: 'House rules' } } ]);
		expect(text).not.toContain(room.gmKey);
		expect(text).not.toContain(room.deviceToken);
		expect(info.room.lastExportAt).not.toBeNull();
	});

	it('restore an export into a new room: a dry run changes nothing, then the import recreates everything', async () => {
		await seedRoom();
		const { bytes } = await exportRoom(gm);
		const target = await t.createRoom('Restored');
		const targetGm = (await t.connect(target.deviceToken)).access_token;
		const upload = (dryRun: boolean) => t.call(`/gm/import${dryRun ? '?dryRun=1' : ''}`, targetGm, { method: 'POST', body: bytes, headers: { 'Content-Type': 'application/gzip' } });

		const dryRun = await (await upload(true)).json();
		const afterDryRun = await (await t.call('/gm/room', targetGm)).json();
		const imported = await (await upload(false)).json();
		const again = await (await upload(false)).json();

		const expected = {
			seats: { matched: 1, created: 1 },
			seatData: { updated: 2 },
			heroes: { created: 3, updated: 0, unchanged: 0, skipped: 0 },
			homebrew: { created: 1, updated: 0, unchanged: 0, skipped: 0 }
		};
		expect(dryRun).toEqual({ dryRun: true, summary: expected });
		expect(afterDryRun.seats).toHaveLength(1);
		expect(imported).toEqual({ dryRun: false, summary: expected });
		expect(again.summary).toEqual({
			seats: { matched: 2, created: 0 },
			seatData: { updated: 0 },
			heroes: { created: 0, updated: 0, unchanged: 2, skipped: 1 },
			homebrew: { created: 0, updated: 0, unchanged: 1, skipped: 0 }
		});

		const alice = await t.join({ code: target.joinCode, seatId: (await (await t.call('/gm/room', targetGm)).json()).seats[1].id });
		const aliceAccess = (await t.connect(alice.deviceToken)).access_token;
		const kalla = await (await t.call('/data/forgesteel-heroes/kalla', aliceAccess)).json();
		const hidden = await (await t.call('/data/forgesteel-hidden-setting-ids', aliceAccess)).json();
		const deleted = await (await t.call('/gm/heroes/deleted', targetGm)).json();
		expect(alice.seat.name).toBe('Alice');
		expect(kalla.data).toEqual({ id: 'kalla', name: 'Kalla', state: { staminaDamage: 3 }, _syncSteel: { rev: 1 } });
		expect(hidden).toEqual({ data: [ 'orden' ] });
		expect(deleted.data.map((h: { id: string }) => h.id)).toEqual([ 'gone' ]);
	});

	it('reject a file that isn\'t a room export', async () => {
		const response = await t.call('/gm/import', gm, { method: 'POST', body: JSON.stringify({ heroes: [] }) });

		expect(response.status).toBe(400);
		expect((await response.json()).message).toContain('isn\'t a valid Sync Steel room export');
	});
});

describe('GM snapshot restore', () => {
	it('lists the snapshots and exports this room from one, ready to import', async () => {
		await t.close();
		const dir = mkdtempSync(join(tmpdir(), 'sync-steel-gm-snapshots-'));
		t = await startTestServer({ snapshotDir: dir });
		room = await t.createRoom('Thursday group');
		gm = (await t.connect(room.deviceToken)).access_token;
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 2 } });
		createSnapshotter({ db: t.db, dir: dir, keep: 3, keepWeekly: 2, now: () => t.clock.now + (6 * 60 * 60 * 1000) }).snapshotIfDue();
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 50 } });

		const list = await (await t.call('/gm/snapshots', gm)).json();
		const missing = await t.call('/gm/snapshots/2020-01-01/export', gm);
		const exported = await t.call('/gm/snapshots/2026-11-22/export', gm);
		const file = Buffer.from(await exported.arrayBuffer());
		const imported = await (await t.call('/gm/import', gm, { method: 'POST', body: file, headers: { 'Content-Type': 'application/gzip' } })).json();
		const kalla = await (await t.call('/data/forgesteel-heroes/kalla', alice.access)).json();

		expect(list).toEqual({ data: [ { date: '2026-11-22' } ] });
		expect(missing.status).toBe(404);
		expect(exported.headers.get('content-disposition')).toContain('sync-steel-thursday-group-2026-11-22-snapshot.json.gz');
		expect(imported.summary.heroes).toEqual({ created: 0, updated: 1, unchanged: 0, skipped: 0 });
		expect(kalla.data.state).toEqual({ staminaDamage: 2 });
	});

	// Snapshots outlive migrations, so every schema a snapshot could have must still restore
	it.each(loadMigrations().map(migration => migration.version))('restores a snapshot taken at schema version %i', async version => {
		await t.close();
		const dir = mkdtempSync(join(tmpdir(), 'sync-steel-gm-old-snapshots-'));
		t = await startTestServer({ snapshotDir: dir });
		room = await t.createRoom('Thursday group');
		gm = (await t.connect(room.deviceToken)).access_token;
		const alice = await player('Alice');
		await t.putHero(alice.access, { id: 'kalla', name: 'Kalla', state: { staminaDamage: 50 } });
		const old = openDatabase(join(dir, 'source.db'));
		migrate(old, loadMigrations().slice(0, version));
		old.prepare('INSERT INTO rooms (id, name, join_code_hash, gm_key_hash, created_at, code_rotated_at) VALUES (?, ?, ?, ?, ?, ?)').run(room.room.id, 'Thursday group', 'code', 'key', 'x', 'x');
		old.prepare('INSERT INTO seats (id, room_id, name, is_gm, created_at) VALUES (?, ?, ?, 0, ?)').run(alice.seat.id, room.room.id, 'Alice', 'x');
		old.prepare('INSERT INTO heroes (room_id, id, seat_id, data, hash, rev, created_rev, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?)')
			.run(room.room.id, 'kalla', alice.seat.id, JSON.stringify({ id: 'kalla', name: 'Kalla', state: { staminaDamage: 2 } }), 'hash', 'x');
		old.prepare('VACUUM INTO ?').run(join(dir, 'sync-steel-2026-11-22.db'));
		old.close();

		const exported = await t.call('/gm/snapshots/2026-11-22/export', gm);
		const file = Buffer.from(await exported.arrayBuffer());
		const imported = await (await t.call('/gm/import', gm, { method: 'POST', body: file, headers: { 'Content-Type': 'application/gzip' } })).json();
		const kalla = await (await t.call('/data/forgesteel-heroes/kalla', alice.access)).json();

		expect(exported.status).toBe(200);
		expect(imported.summary.heroes).toMatchObject({ updated: 1 });
		expect(kalla.data.state).toEqual({ staminaDamage: 2 });
	});
});
