-- Preserve an assigned owner on the oldest lead if the oldest lead is unassigned.
UPDATE leads
SET owner_id = COALESCE(
  owner_id,
  (
    SELECT d.owner_id
    FROM leads d
    WHERE d.submission_id = leads.submission_id
      AND d.owner_id IS NOT NULL
    ORDER BY d.created_at ASC, d.id ASC
    LIMIT 1
  )
)
WHERE submission_id IS NOT NULL
  AND owner_id IS NULL
  AND id = (
    SELECT k.id
    FROM leads k
    WHERE k.submission_id = leads.submission_id
    ORDER BY k.created_at ASC, k.id ASC
    LIMIT 1
  );

-- Move notes from duplicate leads onto the oldest lead.
UPDATE notes
SET lead_id = (
  SELECT k.id
  FROM leads k
  WHERE k.submission_id = (SELECT l.submission_id FROM leads l WHERE l.id = notes.lead_id)
  ORDER BY k.created_at ASC, k.id ASC
  LIMIT 1
)
WHERE lead_id IN (
  SELECT l.id
  FROM leads l
  WHERE l.submission_id IS NOT NULL
    AND l.id != (
      SELECT k.id
      FROM leads k
      WHERE k.submission_id = l.submission_id
      ORDER BY k.created_at ASC, k.id ASC
      LIMIT 1
    )
);

-- Delete the duplicate lead rows, keeping only the oldest per submission_id.
DELETE FROM leads
WHERE submission_id IS NOT NULL
  AND id != (
    SELECT k.id
    FROM leads k
    WHERE k.submission_id = leads.submission_id
    ORDER BY k.created_at ASC, k.id ASC
    LIMIT 1
  );

CREATE UNIQUE INDEX idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
