ALTER TABLE catalog_delivery_jobs ADD COLUMN model_menu_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (model_menu_enabled IN (0,1));

CREATE TABLE catalog_model_menu_options (
  delivery_job_id TEXT NOT NULL REFERENCES catalog_delivery_jobs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  choice_id TEXT NOT NULL,
  label TEXT NOT NULL,
  PRIMARY KEY (delivery_job_id, position),
  UNIQUE (choice_id)
);
