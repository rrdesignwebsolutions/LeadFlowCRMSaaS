ALTER TABLE catalog_products ADD COLUMN card_interest_type TEXT
  CHECK (card_interest_type IS NULL OR card_interest_type IN ('no_interest', 'machine_fee'));
