-- The threebot.dev visit counts, in their own database (binding COUNTS). One running total per day and combination.
-- No row describes a single visit or visitor.
CREATE TABLE IF NOT EXISTS counts (
  day TEXT NOT NULL,       -- UTC day, YYYY-MM-DD
  event TEXT NOT NULL,     -- the allowed values are in src/site-counts.ts
  page TEXT NOT NULL,
  source TEXT NOT NULL,
  n INTEGER NOT NULL CHECK (n > 0),
  PRIMARY KEY (day, event, page, source)
) WITHOUT ROWID;
