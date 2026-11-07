create table usage_ledger (
  id uuid primary key,
  provider text not null check (provider in ('voyage', 'anthropic')),
  model text not null,
  input_tokens int,
  output_tokens int,
  cost_usd numeric(12, 6) not null,
  created_at timestamptz not null default now()
);
create index usage_ledger_created_idx on usage_ledger (created_at);
