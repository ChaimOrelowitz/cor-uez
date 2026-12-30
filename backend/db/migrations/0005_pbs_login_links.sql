-- 0005_pbs_login_links.sql
-- One-time PBS auto-login links (POST /api/v1/businesses/:id/pbs-login-link).
-- Run this manually against the production Supabase project (SQL editor or psql)
-- BEFORE deploying the code that uses it. Safe to run more than once.
--
-- Only a SHA-256 hash of each token is stored, so a copy of this table can't
-- be used to sign in. Rows are kept after use: they back the hourly limit.

create table if not exists uez_pbs_login_tokens (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references uez_applications(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_uez_pbs_login_tokens_application_created
  on uez_pbs_login_tokens (application_id, created_at desc);

-- Service key only; no policies on purpose.
alter table uez_pbs_login_tokens enable row level security;
