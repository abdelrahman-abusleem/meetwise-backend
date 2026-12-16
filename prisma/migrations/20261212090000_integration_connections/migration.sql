-- Masked integration connection registry (Phase 5/6).
-- Additive migration; stores SSRF-validated endpoints and credential aliases only (zero plaintext secrets).
BEGIN;

CREATE TABLE integration_connections (
  id UUID PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('JIRA', 'GITHUB', 'VEXA', 'GOOGLE_CALENDAR')),
  department_id UUID NULL REFERENCES departments(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  display_name VARCHAR(120) NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
  base_url VARCHAR(512) NOT NULL CHECK (base_url ~ '^https://'),
  target_key VARCHAR(200) NULL CHECK (target_key IS NULL OR char_length(btrim(target_key)) BETWEEN 1 AND 200),
  credential_alias VARCHAR(120) NULL CHECK (credential_alias IS NULL OR char_length(btrim(credential_alias)) BETWEEN 1 AND 120),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_by_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  key_hash CHAR(64) NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  last_tested_at TIMESTAMPTZ(3) NULL,
  last_test_status TEXT NULL CHECK (last_test_status IS NULL OR last_test_status IN ('CONFIGURED', 'UNCONFIGURED_CREDENTIALS', 'DISABLED')),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT integration_connections_actor_key_unique UNIQUE (created_by_id, key_hash)
);

CREATE INDEX integration_connections_created_idx
  ON integration_connections (created_at DESC, id DESC);

CREATE INDEX integration_connections_provider_idx
  ON integration_connections (provider, status);

COMMIT;
