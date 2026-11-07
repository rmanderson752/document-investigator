# 0002: Live link on Vercel and Neon from MVP 1

**Status:** Accepted, 2026-11-06

**Problem:** Decide how interviewers see the project and where Postgres runs.

**Decision:** Deploy in MVP 1 on Vercel, with Neon Postgres, Vercel Blob for PDFs, and a shared access code.

**Alternatives:** Local with Postgres in Docker, deploying later (the engineer's recommendation). Supabase instead of Neon.

**Tradeoffs:** A link can be sent to anyone, and real hosting limits shape the design. MVP 1 gets bigger: direct-to-storage uploads, work that respects a 5-minute function limit, and an access code.

**Why Neon over Supabase:** Free Supabase projects pause after 1 week of inactivity, which could break a demo link just as an interviewer opens it. Neon scales to zero and wakes on the next query. It also offers 1 GB per project against Supabase's 500 MB.

**Limits that shaped the design:** 4.5 MB request bodies, 5-minute functions, and 2 GB memory on Vercel's free plan. Going over Blob's 1 GB limit locks Blob for 30 days.
