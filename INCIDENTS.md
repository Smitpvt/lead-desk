# Production Incidents and Resolutions

This document covers six problems reported by users: what caused them, how they were fixed, and how the fixes were tested.

## 1. Daily digest missed late-night leads

**Problem**

Leads submitted between 12:00 AM and 5:30 AM IST were missing from the morning email summary, even though they were saved in the database.

**Investigation**

Claude pointed me to `server/lib/digest.js`. Antigravity explained that the start time had no IST offset, while the end time already used `+05:30`.

The README says the server clock is IST, but Lambda uses UTC by default. This is why the bug does not appear on a laptop in India.

**Cause**

The start time used `new Date(${ymd}T00:00:00)` without a timezone offset. On a UTC server, this did not represent midnight IST and caused early-morning leads to be excluded.

**Fix**

Added `+05:30` to the start timestamp so both boundaries use IST, regardless of the server timezone.

**Test**

Added a regression test in `test/leads.test.js` that runs the digest with `TZ=UTC` and checks whether a lead submitted at 00:01 IST is included.

**Before the fix:** The 00:01 IST lead was missing, and only the end-of-day lead was returned.

---

## 2. Dashboard lead count was inconsistent

**Problem**

The Dashboard's "Leads today" counter sometimes showed zero or different numbers across requests, even when leads existed in the database.

**Investigation**

Claude pointed me to `leadsToday` and the `/api/stats` endpoint in `server/app.js`. Antigravity explained how AWS Lambda handles multiple application instances and why an in-memory counter could give different results.

**Cause**

Each application instance maintained its own `leadsToday` variable. The date check also used `clock().toDateString()`, which depended on the server timezone instead of IST.

**Fix**

Removed the in-memory counter. The `/api/stats` endpoint now counts leads directly from the database using `COUNT(*)` and explicit IST midnight boundaries.

**Test**

Added two tests. One sends a lead to the first app instance and checks that the second instance counts it. The other checks the IST midnight boundary.

**Before the fix:** Both tests got `{ leadsToday: 0 }` instead of `{ leadsToday: 1 }`.

---

## 3. Leads page was making too many database queries

**Problem**

The Leads page became slow in production as the number of leads increased.

**Investigation**

Claude pointed me to the `/api/leads` endpoint and the notes migration. Antigravity identified that the endpoint was running separate queries for each lead and that `notes.lead_id` had no index.

**Cause**

The endpoint used an N+1 query pattern to fetch owner details and count notes individually for every lead. The missing index also made note lookups less efficient.

**Fix**

Replaced the individual queries with `LEFT JOIN` operations for users and notes, using `GROUP BY leads.id`. Also added `005_notes_lead_id_index.sql` to create an index on `notes.lead_id`.

**Test**

Added tests to check the query count for different numbers of leads and verify that `owner_name` and `notes_count` are returned correctly.

**Before the fix:** Fetching 20 leads required 41 queries, compared with 5 queries for 2 leads.

---

## 4. Sales managers could access other teams' leads

**Problem**

Sales managers could see Accounts team leads on the Leads page. They could also access restricted lead details and add notes through the API.

**Investigation**

Claude pointed me to `server/lib/access.js` and the lead routes in `server/app.js`. Antigravity confirmed that the manager access rule was too broad and that the detail and notes endpoints were missing scope checks.

**Cause**

The `leadScope` function treated managers like administrators. The individual lead and notes endpoints only checked the lead ID without checking the user's team.

**Fix**

Updated `leadScope` so managers can only access leads belonging to their team. Applied the same access conditions to `GET /api/leads/:id` and `POST /api/leads/:id/notes`. Unauthorized requests now return `404`.

**Test**

Added tests for administrators, managers, and members across the listing, detail, and notes endpoints.

**Before the fix:** The sales manager received 4 leads instead of the expected 3, including the restricted Accounts lead.

---

## 5. Existing notes appeared without their text

**Problem**

The lead detail page showed note authors and timestamps, but the actual note text was blank for existing and seeded notes.

**Investigation**

Claude pointed me to the notes migrations, seed script, and lead detail API. Antigravity identified an incorrect condition in migration `003_notes_content.sql` and missing `content` values in the seed data.

**Cause**

The migration used `WHERE content IS NOT NULL` when copying text from `body`. This skipped the records that needed updating. The seed script also inserted notes into `body` without filling `content`.

**Fix**

Added `004_backfill_notes_content.sql` to copy `body` into `content` wherever `content` is NULL. Updated `server/seed.js` to insert both fields. The existing migration was left unchanged.

**Test**

Added a test that applies migrations 001–003, inserts an old note containing only `body`, runs the remaining migrations, and checks the lead detail API response.

**Before the fix:** The existing note's text was `null` instead of `Old follow-up note`.

---

## 6. Repeated form submissions created duplicate leads

**Problem**

On slow connections, tapping Send more than once could create duplicate leads and send multiple thank-you emails. The frontend already sent a `submission_id`, but the backend wasn't using it to prevent duplicates.

**Investigation**

Claude pointed me to `POST /api/leads` and the initial database migration. Antigravity confirmed that the email was being sent before the database insert and that there was no uniqueness check for `submission_id`.

**Cause**

The backend didn't enforce the submission ID. Two requests with the same ID could therefore create separate leads and send separate emails.

**Fix**

Added `006_dedupe_leads_submission_id.sql` to keep the oldest duplicate, preserve its assigned owner, move associated notes, remove duplicate records, and create a partial unique index for non-NULL submission IDs.

Updated `POST /api/leads` to save the lead first using `ON CONFLICT`. If the same submission already exists, the API returns the existing lead ID without sending another email. Thank-you emails are sent only for newly inserted leads.

**Test**

Added tests for simultaneous submissions with the same ID, submissions with NULL IDs, and the duplicate cleanup migration.

**Before the fix:** Two simultaneous requests returned different lead IDs instead of creating one lead.

**Trade-off:** Saving the lead before sending the email protects the enquiry from being lost if email delivery fails. However, if the email fails after the lead is saved, retrying the same submission won't send the email again because the lead already exists. Email retry handling would need a separate solution.

---

## Test Setup Note

Before I changed anything, `npm test` failed on Node 24.19 with:

`Error: Cannot find module 'D:\issue\lead-desk\test'` (`MODULE_NOT_FOUND`).

Node treated the `test/` folder as a single file.

- Old script: `node --test test/`
- New script: `node --test "test/*.test.js"`

The command is still `npm test`. All 12 tests now pass.

---

## How I used AI

Claude read the repo, pointed out the likely causes and wrote the prompts I used.

Antigravity confirmed the causes and wrote the tests and fixes. I approved each step before it continued. AI also helped draft this document. The full chats are in `TRANSCRIPT.md`.