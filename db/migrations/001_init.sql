create extension if not exists vector;

create table documents (
  id uuid primary key,
  owner_id uuid not null,
  title text not null,
  blob_pathname text not null,
  size_bytes bigint not null,
  page_count int,
  created_at timestamptz not null default now()
);
create index documents_owner_idx on documents (owner_id, created_at desc);

create table ingestion_runs (
  id uuid primary key,
  document_id uuid not null references documents on delete cascade,
  attempt int not null,
  stage text not null check (stage in ('extracting', 'chunking', 'embedding', 'complete')),
  status text not null check (status in ('running', 'succeeded', 'failed')),
  error_code text,
  error_message text,
  chunks_total int,
  chunks_embedded int not null default 0,
  started_at timestamptz not null default now(),
  heartbeat_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (document_id, attempt)
);
create unique index ingestion_runs_one_running on ingestion_runs (document_id) where status = 'running';

create table chunks (
  id uuid primary key,
  document_id uuid not null references documents on delete cascade,
  ordinal int not null,
  section_path text[] not null,
  page_start int not null,
  page_end int not null,
  content text not null,
  token_estimate int not null,
  embedding vector(1024),
  unique (document_id, ordinal)
);

create table question_logs (
  id uuid primary key,
  document_id uuid not null references documents on delete cascade,
  question text not null,
  retrieved jsonb not null,
  answer text,
  citations jsonb,
  model text not null,
  input_tokens int,
  output_tokens int,
  latency_ms int not null,
  created_at timestamptz not null default now()
);
create index question_logs_document_idx on question_logs (document_id, created_at desc);
