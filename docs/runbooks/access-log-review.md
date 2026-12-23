# Access log review

Every allowed view of one engineer's page, and every aggregate over fewer
than 5 people, writes a row per person to `app.access_log` in the same
transaction as the read ([ADR 0010](../decisions/0010-access-checked-twice.md)).
This runbook is how a platform admin checks who looked at whom.

## Who can read it

Platform admins only. The route refuses everyone else with 403, and the
table's row-level security returns no rows to anyone else. The API role can
insert a row only with itself as the viewer, and cannot update or delete
one. The retention job never drops `access_log`.

## Where

- Dashboard: Admin, then Access log (`/admin/access-log`).
- API: `GET /v1/admin/access-log?from=&to=&subject=&cursor=`
  ([api.md](../api.md#access-log)). For example, every view of one engineer
  in November:

  ```sh
  curl -H 'Authorization: Bearer <admin token>' \
    'https://<api host>/v1/admin/access-log?from=2026-11-01&to=2026-12-01&subject=<employee id>'
  ```

Each entry has the viewer, the subject, the route template and the UTC time.
An aggregate route template, such as `/v1/leaders/{managerId}/rollup`, means
the viewer opened a report over fewer than 5 people that included the subject.
It never has a query string or what the viewer saw.

## What to look for

Do this monthly, and whenever someone asks who has seen their data.

1. Views by people who are not admins and not in the subject's chain. The
   route and the database both refuse these, so one appearing means the
   access rule is broken. Treat it as an incident: stop the API, keep the
   log, and tell the project leads.
2. One viewer opening many people's pages in a short time. Managers look at
   their reports. A sweep across a whole org is worth asking about.
3. Admin views. Admins can see everyone. Check that each one had a reason,
   such as a support request.
4. Views of people who have left. Their data stays until the retention
   window ends, so views can still happen. Check they had a reason.

To check whether a viewer was in a subject's chain on the day of a view, run
this as the migration role:

```sql
select app.reports_to('<viewer id>', '<subject id>', '<YYYY-MM-DD>');
```

## When someone asks who viewed their data

Filter by `subject` for the range they ask about and send them the viewer
names, times and routes. Do not send them other people's rows.

## Not covered

- `/v1/me/data` does not write the log. It shows callers only themselves.
- Reading the access log does not write the log.
- Aggregate reports (`/v1/org`, `/v1/leaders`, `/v1/skills/adoption`,
  `/v1/practice/health`) over 5 or more people do not write the log. Over
  fewer, they write one row per person with the aggregate's route template
  ([api.md](../api.md#small-populations-write-the-access-log)).
