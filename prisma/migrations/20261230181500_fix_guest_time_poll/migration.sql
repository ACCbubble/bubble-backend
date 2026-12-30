BEGIN;
SET LOCAL lock_timeout = '5s';

-- Repair only the original, disposable demo poll. Existing real polls are untouched.
CREATE TEMP TABLE guest_time_polls ON COMMIT DROP AS
SELECT p.id AS poll_id, e.id AS event_id,
       (p.created_at AT TIME ZONE 'America/Chicago')::date AS local_day
FROM polls p JOIN events e ON e.id = p.event_id
JOIN groups g ON g.id = e.group_id
JOIN users owner ON owner.id = g.creator_id AND owner.id = e.creator_id
JOIN users author ON author.id = p.user_id
WHERE owner.phone ~ '^guest:[0-9a-f-]{36}:you$'
  AND author.phone = regexp_replace(owner.phone, ':you$', ':colin')
  AND p.question = 'What time should we meet?' AND p.setup_field IS NULL
  AND p.created_at IS NOT NULL AND p.created_at <= e.created_at + interval '1 minute'
  AND (SELECT count(*) FROM options o WHERE o.poll_id = p.id) = 2
  AND (SELECT count(DISTINCT o.option_text) FROM options o WHERE o.poll_id = p.id AND o.option_text IN ('12:00 PM','1:00 PM')) = 2;

UPDATE options o SET option_text = t.iso, option_value = t.iso
FROM (
  SELECT o2.id, to_char(((f.local_day + ((12 - extract(dow FROM f.local_day)::int) % 7 + 1)
    + CASE WHEN o2.option_text = '12:00 PM' THEN time '12:00' ELSE time '13:00' END)
    AT TIME ZONE 'America/Chicago') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS iso
  FROM guest_time_polls f JOIN options o2 ON o2.poll_id = f.poll_id
) t WHERE o.id = t.id;

UPDATE polls SET setup_field = 'eventTime' WHERE id IN (SELECT poll_id FROM guest_time_polls);

-- A guest who already cast the deciding vote should see their chosen time on refresh.
WITH winners AS (
  SELECT f.event_id, o.option_value, o.option_value::timestamptz AS winning_time
  FROM guest_time_polls f JOIN options o ON o.poll_id = f.poll_id
  JOIN votes v ON v.poll_id = f.poll_id AND v.option_id = o.id
  GROUP BY f.event_id, o.option_value
  HAVING count(DISTINCT v.user_id) >= 2
), updated AS (
  UPDATE events e SET event_time = w.winning_time FROM winners w
  WHERE e.id = w.event_id AND e.event_time IS NULL
  RETURNING e.id, e.event_time
)
UPDATE planner_checklist c SET status = 'resolved', value = to_char(u.event_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), updated_at = now()
FROM updated u WHERE c.event_id = u.id AND c.key = 'time' AND c.status = 'open';

COMMIT;
