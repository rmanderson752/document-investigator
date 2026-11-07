# 0008: Per-browser document ownership and private storage

**Status:** Accepted, 2026-11-06

**Problem:** Only the person who uploaded a document should be able to see or delete it, without building accounts.

**Decision:** Passing the access check issues a random `owner_id` in a signed, httpOnly cookie. Every document query filters on it, and other browsers get a 404. PDFs live in a private Blob store under the owner's prefix.

**Alternatives:** A shared library for everyone with the access code (the engineer's recommendation). Full user accounts. A public Blob store.

**Tradeoffs:** Real separation with no login. Clearing cookies or changing devices loses access, and those files keep using storage until removed by hand. There's no shared sample document, so every visitor starts empty. A private store means PDFs can only be read through our code, and this setting can't be changed after the store is created.

**Why:** The project owner's call. Each user must be the only one who can see and delete their documents.
