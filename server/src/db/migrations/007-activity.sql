-- When anything last changed, which decides when the database is next copied (snapshots.ts). One row.

CREATE TABLE activity (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	-- The edit day of the last change (edit-days.ts), and when it was made. NULL until the first change after
	-- this migration.
	edit_day TEXT,
	changed_at TEXT,
	-- The first change that isn't in a copy yet, or NULL if the latest copy has everything
	dirty_since TEXT
) STRICT;

-- Starts as changed, so the first copy is made when the server starts
INSERT INTO activity (id, dirty_since) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
