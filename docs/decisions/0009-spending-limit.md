# 0009: A $5 monthly spending limit enforced in the app

**Status:** Accepted, 2026-11-06

**Problem:** Spending should never pass a set amount. Anthropic offers a hard monthly limit. Voyage's docs describe no spending cap, and its billing data updates every 24 hours.

**Decision:** A `usage_ledger` table in Postgres. Each paid call reserves its estimated cost under a lock before running, and is refused if that would pass $5 for the month or 50 cents for the day. The same limit is also set in the Anthropic Console.

**Alternatives:** Daily request caps, which limit usage rather than dollars. Atlas billing alerts alone, which only notify after the fact. Atlas project rate limits, which only limit speed.

**Tradeoffs:** A real ceiling that also survives simultaneous requests, at the cost of one table and an extra query per paid call. The daily slice means one busy day can pause the app until tomorrow, even with monthly budget left.

**Limits of the guarantee:** Voyage costs are estimates, recorded 1.5 times high, and ignore free tokens, so the ledger should overstate spend. Each database keeps its own ledger, so local evals don't count against the deployed app. Anything else using the same keys isn't counted. Only Anthropic's limit is enforced by the provider.
