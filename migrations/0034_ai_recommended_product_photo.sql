ALTER TABLE ai_settings
ADD COLUMN recommended_product_photo_enabled INTEGER NOT NULL DEFAULT 0
CHECK (recommended_product_photo_enabled IN (0,1));
