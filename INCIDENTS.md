# Incidents

## 1. Late-night leads missing from the summary
**Reported problem:** Leads submitted between 00:00 and 05:30 AM IST (late-night UTC) are missing from the daily morning email summary in production.
**How I found it:** Checked digestWindow in server/lib/digest.js and compared how start and end are parsed when the server timezone is UTC (AWS Lambda) instead of IST.
**Cause:** server/lib/digest.js line 8 (new Date(${ymd}T00:00:00)) omitted the +05:30 offset, so on a UTC server start resolved to 00:00 UTC (05:30 AM IST) while end on line 9 used +05:30.
**Fix:** Added +05:30 to start in server/lib/digest.js line 8 (new Date(${ymd}T00:00:00+05:30)) so both window boundaries use IST regardless of the server timezone.
**Test:** digest includes leads just after IST midnight even when server runs in UTC in test/leads.test.js. It runs runDigest in a subprocess with TZ=UTC; before the fix, it failed because 'Just After Midnight' (00:01 IST) was excluded and only ['End Of Day'] was returned.

## 2. "Leads today" drops to zero
**Reported problem:** The "Leads today" counter on the Dashboard randomly drops to 0 or shows different numbers across requests.
**How I found it:** Checked leadsToday and GET /api/stats in server/app.js against the Production section of README.md, which explains that Lambda runs multiple copies that freeze and shut down.
**Cause:** server/app.js lines 13–14, 51–55, and 58–60 stored leadsToday in an in-memory variable per app instance and checked day changes using clock().toDateString() (server local timezone instead of IST).
**Fix:** Removed the in-memory counter from server/app.js and updated GET /api/stats to query SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ? using explicit +05:30 IST day start/end bounds.
**Test:** leadsToday is shared across two app instances using the same database and leadsToday counts leads using the IST midnight boundary in test/leads.test.js. Before the fix, both failed with { leadsToday: 0 } instead of { leadsToday: 1 }.

## 3. Slow leads list
**Reported problem:** Loading the Leads page is slow in production because GET /api/leads runs extra queries for every lead (~10 ms network round trip each).
**How I found it:** Inspected GET /api/leads in server/app.js and the schema in server/migrations/002_notes.sql
**Cause:** server/app.js lines 68–72 ran an N+1 loop querying users and COUNT(*) FROM notes for each lead individually, and server/migrations/002_notes.sql had no index on notes.lead_id.
**Fix:** Replaced the loop in server/app.js lines 63–76 with a single LEFT JOIN users and LEFT JOIN notes query using GROUP BY leads.id and COUNT(notes.id) AS notes_count, and added server/migrations/005_notes_lead_id_index.sql (CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes (lead_id)).
**Test:** GET /api/leads query count does not grow with number of leads and returns owner_name and notes_count in test/leads.test.js. Before the fix, it failed with 41 !== 5 (5 queries for 2 leads vs 41 queries for 20 leads).

## 4. Sales manager sees Accounts leads
**Reported problem:**A sales manager sees accounts leads on the Leads page, and users can also read or add notes to restricted leads via GET /api/leads/:id and POST /api/leads/:id/notes.
**How I found it:**Inspected leadScope in server/lib/access.js and checked all /api/leads routes in server/app.js to see where access rules were applied
**Cause:** server/lib/access.js line 6 grouped manager with admin (1 = 1), and server/app.js lines 76 (GET /api/leads/:id) and 94 (POST /api/leads/:id/notes) only queried WHERE id = ? without checking leadScope(req.user).
**Fix:** Updated server/lib/access.js line 7 so manager returns leads.team = ? with [user.team], and applied AND (${scope.where}) with ...scope.params in both GET /api/leads/:id and POST /api/leads/:id/notes in server/app.js so unauthorized requests return 404.
**Test:**access rules scope leads, detail, and notes for admin, manager, and member in test/leads.test.js. Before the fix, it failed because GET /api/leads for the sales manager returned all 4 leads ([1, 2, 3, 4], including the accounts lead) instead of [1, 2, 3].

## 5. Notes show up empty
**Reported problem:** Existing notes (and seeded notes) show the author and timestamp on the lead detail page, but the note text is blank.
**How I found it:** Checked server/migrations/003_notes_content.sql, server/seed.js, and GET /api/leads/:id in server/app.js, and saw GET /api/leads/:id reads notes.content AS text while content was NULL for old and seeded notes.
**Cause:** server/migrations/003_notes_content.sql line 4 (UPDATE notes SET content = body WHERE content IS NOT NULL;) had a backwards WHERE condition so it updated 0 rows; server/seed.js lines 34 and 53 also only inserted body and left content as NULL.
**Fix:** Added server/migrations/004_backfill_notes_content.sql (UPDATE notes SET content = body WHERE content IS NULL;) to backfill missed rows without editing migration 003, and updated server/seed.js lines 34 and 52–54 to insert both body and content.
**Test:** notes created before content backfill still have text after remaining migrations in test/leads.test.js. It applies migrations 001–003, inserts a note with only body, runs migrate(db), and calls GET /api/leads/:id; before the fix, it failed because notes[0].text was null instead of 'Old follow-up note'.

## 6. Duplicate leads and thank-you emails
**Reported problem:** Double-tapping Send on slow connections creates duplicate leads and sends duplicate thank-you emails even though submission_id is sent by the form.
**How I found it:** Checked POST /api/leads in server/app.js and server/migrations/001_init.sql.
**Cause:** server/app.js lines 41–51 called mailer.send before inserting into leads, and never checked submission_id or enforced uniqueness on it in the database.
**Fix:** Added server/migrations/006_dedupe_leads_submission_id.sql to keep the oldest lead per submission_id, preserve any assigned owner_id, move notes to the kept lead, delete duplicates, and create a partial unique index WHERE submission_id IS NOT NULL. Updated POST /api/leads in server/app.js to save first using ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING, return 200 with the existing lead's id on conflict (changes === 0), and only send the thank-you email when a new lead is inserted (changes === 1).
**Test:** simultaneous POST /api/leads with same submission_id creates one lead and one email, while null submission_id creates separate leads and migration 006 merges duplicate leads, keeps oldest, preserves owner and notes, and adds unique index in test/leads.test.js. Before the fix, simultaneous requests returned two different lead IDs (1 !== 2) and migration 006 did not exist (2 !== 1).