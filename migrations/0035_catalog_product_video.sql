CREATE TABLE catalog_videos (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (organization_id, product_id)
);

CREATE TABLE catalog_video_deliveries (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
  inbound_external_id TEXT NOT NULL,
  explicit_request INTEGER NOT NULL CHECK (explicit_request IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'needs_review')),
  message_id TEXT,
  error_summary TEXT,
  locked_until TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (organization_id, conversation_id, product_id, inbound_external_id)
);

CREATE UNIQUE INDEX idx_catalog_video_once
  ON catalog_video_deliveries(organization_id, conversation_id, product_id)
  WHERE explicit_request=0 AND status IN ('pending', 'processing', 'sent', 'needs_review');

CREATE INDEX idx_catalog_video_pending
  ON catalog_video_deliveries(status, created_at);
