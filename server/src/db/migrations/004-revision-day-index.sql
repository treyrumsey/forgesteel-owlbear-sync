-- Every save prunes the hero's old revisions, which looks up each day's last revision. created_at is stored
-- after the gzipped hero, so without this index each lookup reads every revision's data.
-- The expression must match the one in PRUNE_REVISIONS_SQL (store/heroes.ts).
CREATE INDEX hero_revisions_day ON hero_revisions (room_id, hero_id, substr(created_at, 1, 10), rev);
