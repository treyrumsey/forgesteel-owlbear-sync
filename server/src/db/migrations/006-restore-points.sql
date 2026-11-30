-- Each hero keeps a few whole revisions as restore points: the last one from before each of its latest edit days
-- (store/heroes.ts, edit-days.ts).

-- NULL for revisions from before this migration: their edit day is their date in the server's time zone
ALTER TABLE hero_revisions ADD COLUMN edit_day TEXT;
-- The edit day this revision comes before, if it's a restore point. These aren't pruned, and always hold the
-- whole hero, so they don't depend on a shared body.
ALTER TABLE hero_revisions ADD COLUMN restore_point_for TEXT;

CREATE INDEX hero_revisions_restore_points ON hero_revisions (room_id, hero_id, rev) WHERE restore_point_for IS NOT NULL;
