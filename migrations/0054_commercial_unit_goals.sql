ALTER TABLE sales ADD COLUMN units INTEGER NOT NULL DEFAULT 1
  CHECK (units >= 1 AND units <= 1000000);

ALTER TABLE commercial_monthly_goals ADD COLUMN units INTEGER
  CHECK (units IS NULL OR (units >= 1 AND units <= 1000000));
ALTER TABLE commercial_monthly_goals ADD COLUMN revenue_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (revenue_enabled IN (0, 1));
