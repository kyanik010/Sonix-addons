-- Sonix Addons PostgreSQL schema for isolated per-client libraries

CREATE TABLE IF NOT EXISTS sonix_clients (
  client_id TEXT PRIMARY KEY,
  edit_token_hash TEXT NOT NULL,
  selected_channels JSONB NOT NULL DEFAULT '[]'::jsonb,
  selected_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
  home_catalogs BOOLEAN NOT NULL DEFAULT FALSE,
  proxy_mode TEXT NOT NULL DEFAULT 'none',
  proxy_url_enc TEXT,
  proxy_password_enc TEXT,
  show_clean BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sonix_clients_updated_at
  ON sonix_clients (updated_at DESC);
