-- Most saves change only a hero's state or a heroic resource value, so revisions and merge copies share the rest
-- of the hero, its body (store/hero-packing.ts). heroes.data stays the whole hero. Existing rows aren't converted:
-- they stay whole, and are removed as usual.

-- Gzipped JSON. A body belongs to one hero, and is deleted when none of its revisions or merge copies use it.
CREATE TABLE hero_bodies (
	room_id TEXT NOT NULL,
	hero_id TEXT NOT NULL,
	hash TEXT NOT NULL,
	data BLOB NOT NULL,
	PRIMARY KEY (room_id, hero_id, hash),
	FOREIGN KEY (room_id, hero_id) REFERENCES heroes (room_id, id)
) STRICT;

-- With a body_hash, data is only the part that isn't in the body. NULL means data is the whole hero.
ALTER TABLE hero_revisions ADD COLUMN body_hash TEXT;
ALTER TABLE hero_session_writes ADD COLUMN body_hash TEXT;
-- The hash of the whole merge copy, to check it when it's read. NULL for copies from before this migration.
ALTER TABLE hero_session_writes ADD COLUMN data_hash TEXT;

-- Finding unused bodies looks up body_hash, which is stored after data: without these, it would read every copy's data
CREATE INDEX hero_revisions_body ON hero_revisions (room_id, hero_id, body_hash);
CREATE INDEX hero_session_writes_body ON hero_session_writes (room_id, hero_id, body_hash);

-- Saves the server couldn't merge, as they were sent, so the GM can recover them. data is the gzipped whole hero.
-- AUTOINCREMENT, so an id never comes to mean a different save.
CREATE TABLE hero_rejected_saves (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	room_id TEXT NOT NULL,
	hero_id TEXT NOT NULL,
	seat_id TEXT,
	device_id TEXT,
	reason TEXT NOT NULL CHECK (reason IN ('damaged', 'missing')),
	hash TEXT NOT NULL,
	created_at TEXT NOT NULL,
	data BLOB NOT NULL,
	FOREIGN KEY (room_id, hero_id) REFERENCES heroes (room_id, id)
) STRICT;
CREATE INDEX hero_rejected_saves_hero ON hero_rejected_saves (room_id, hero_id, id);
