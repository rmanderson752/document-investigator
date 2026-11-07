#!/bin/sh
set -e
mkdir -p test-pdfs
[ -f test-pdfs/attention.pdf ] || curl -sSL --max-time 90 -o test-pdfs/attention.pdf "https://arxiv.org/pdf/1706.03762"
[ -f test-pdfs/postgresql-18.pdf ] || curl -sSL --max-time 240 -o test-pdfs/postgresql-18.pdf "https://www.postgresql.org/files/documentation/pdf/18/postgresql-18-US.pdf"
ls -l test-pdfs
