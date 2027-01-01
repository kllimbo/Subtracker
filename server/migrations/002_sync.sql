ALTER TABLE records ADD COLUMN field_clocks JSONB NOT NULL DEFAULT '{}';
ALTER TABLE account_state
  ADD COLUMN preference_clocks JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN preferences_seq BIGINT NOT NULL DEFAULT 0;
UPDATE account_state SET preferences_seq = seq WHERE preferences_version > 0;
