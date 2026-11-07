alter table question_logs add column citation_coverage real check (citation_coverage between 0 and 1);
