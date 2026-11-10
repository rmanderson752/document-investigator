create table comparisons (
  id uuid primary key,
  owner_id uuid not null,
  base_document_id uuid not null references documents on delete cascade,
  target_document_id uuid not null references documents on delete cascade,
  relationship text not null check (relationship in ('versions', 'separate')),
  status text not null check (status in ('aligning', 'ready', 'failed')),
  error_message text,
  sections_total int,
  sections_changed int,
  heartbeat_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (base_document_id <> target_document_id)
);
create index comparisons_owner_idx on comparisons (owner_id, created_at desc);
create unique index comparisons_one_per_pair on comparisons (
  owner_id,
  least(base_document_id, target_document_id),
  greatest(base_document_id, target_document_id)
);

create table comparison_sections (
  id uuid primary key,
  comparison_id uuid not null references comparisons on delete cascade,
  ordinal int not null,
  change text not null check (change in ('unchanged', 'modified', 'added', 'removed')),
  base_section_path text[],
  target_section_path text[],
  base_page_start int,
  base_page_end int,
  target_page_start int,
  target_page_end int,
  base_text text,
  target_text text,
  similarity real,
  unique (comparison_id, ordinal)
);
create index comparison_sections_changed_idx on comparison_sections (comparison_id, ordinal) where change <> 'unchanged';

alter table question_logs alter column document_id drop not null;
alter table question_logs add column comparison_id uuid references comparisons on delete cascade;
alter table question_logs add constraint question_logs_one_subject check (num_nonnulls(document_id, comparison_id) = 1);
