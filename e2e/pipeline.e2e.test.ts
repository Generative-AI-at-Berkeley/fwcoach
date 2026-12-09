import { formatMessages } from '@fwcoach/collector';
import { generateDay, type DayTraffic, type SyntheticPerson } from '@fwcoach/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  closeDb,
  DAY,
  INJECTED,
  query,
  replayContaminated,
  replayDay,
  replayShown,
  SEED,
  syntheticOrg,
  waitForStack,
  type ContaminatedUpload,
  type DeviceUpload,
  type ShownUpload,
} from './runner.js';

/**
 * The spec 7.7 acceptance run, automated. Assumes the compose stack is up:
 * `docker compose up -d --wait`. AG-1 owns the runner (./runner.ts) and the
 * synthetic day of traffic every block below starts from: `beforeAll` uploads
 * it once, through the collector's buffer and uploader, before any check runs.
 *
 * Each todo is one acceptance criterion, tagged with the ticket that owns it.
 * The owner turns it into a real test as part of their ticket. Do not delete one.
 */

/** Keys whose string value would be prompt or response text, or a path. */
const CONTENT_KEYS = new Set([
  'prompt',
  'prompt_text',
  'response',
  'response_text',
  'text',
  'content',
  'message',
  'file_path',
  'filepath',
  'path',
  'cwd',
  'workspace_root',
  'notebook_path',
]);
// An absolute or home-relative POSIX path, or a Windows drive path.
const PATH_LIKE = /^(\/|~\/|[a-z]:\\)/i;

/** Where in `value` a string carries text or a path, as `$.a.b` paths. */
function contentIn(value: unknown, at = '$', key = ''): string[] {
  if (typeof value === 'string') {
    return CONTENT_KEYS.has(key.toLowerCase()) || PATH_LIKE.test(value) ? [at] : [];
  }
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, child]) =>
    contentIn(child, `${at}.${k}`, Array.isArray(value) ? key : k),
  );
}

let org: readonly SyntheticPerson[];
let traffic: DayTraffic;
let uploads: DeviceUpload[];
let contaminated: ContaminatedUpload;
let shownUpload: ShownUpload;

beforeAll(async () => {
  await waitForStack();
  org = syntheticOrg();
  traffic = generateDay(org, DAY, SEED);
  uploads = await replayDay(traffic);
  const [first] = traffic.devices;
  if (first === undefined)
    throw new Error('generateDay returned no devices. Check syntheticOrg().');
  contaminated = await replayContaminated(first);
  shownUpload = await replayShown(first);
}, 180_000);
afterAll(closeDb);

describe('end to end', () => {
  describe('collector and ingest', () => {
    it('AG-1: ten synthetic engineers in three departments upload a day of traffic', async () => {
      const engineers = [...new Set(org.map((p) => p.employeeId))].sort();
      const departmentOf = new Map(org.map((p) => [p.employeeId, p.departmentId]));
      const employeeOf = new Map(uploads.map((u) => [u.deviceId, u.employeeId]));
      const sent = traffic.devices.flatMap((d) => d.events.map((e) => e.event_id));

      const rows = await query<{ device_id: string; events: number }>(
        `select device_id, count(*)::int as events from app.event
         where msg_id = any($1::uuid[]) group by device_id`,
        [sent],
      );

      expect(engineers.length).toBeGreaterThanOrEqual(10);
      expect(uploads.map((u) => u.employeeId).sort()).toEqual(engineers);
      expect(new Set(uploads.flatMap((u) => u.outcomes.map((o) => o.kind)))).toEqual(
        new Set(['accepted']),
      );
      // Each device's events stored once, under the device its token maps to.
      // The two retried events in the first device's day count once.
      expect(Object.fromEntries(rows.map((r) => [r.device_id, r.events]))).toEqual(
        Object.fromEntries(
          traffic.devices.map((d) => [d.deviceId, new Set(d.events.map((e) => e.event_id)).size]),
        ),
      );
      expect(
        new Set(rows.map((r) => departmentOf.get(employeeOf.get(r.device_id) ?? ''))).size,
      ).toBe(3);
    });

    it('AG-1: no event in Postgres carries prompt text or a file path', async () => {
      const rows = await query<{ msg_id: string; payload: unknown }>(
        'select msg_id, payload from app.event',
      );
      const replayed = traffic.devices.flatMap((d) => d.events);
      const stored = new Set(rows.map((r) => r.msg_id));

      // Events built from observations that carried prompt text, paths and
      // unlisted keys, so the scan below has something it could catch.
      expect(contaminated.uploaded.length).toBeGreaterThan(0);
      expect(new Set(contaminated.outcomes.map((o) => o.kind))).toEqual(new Set(['accepted']));
      expect(contaminated.uploaded.filter((id) => !stored.has(id))).toEqual([]);
      // msg is neither a content key nor path-like, so the scan below would miss
      // prompt text there. Look for each injected string verbatim instead.
      const fromContaminated = new Set(contaminated.uploaded);
      expect(
        rows
          .filter((r) => fromContaminated.has(r.msg_id))
          .flatMap((r) => INJECTED.filter((s) => JSON.stringify(r.payload).includes(s)))
          .map((s) => `${s} survived`),
      ).toEqual([]);
      expect(rows.length).toBeGreaterThanOrEqual(new Set(replayed.map((e) => e.event_id)).size);
      expect(rows.flatMap((r) => contentIn(r.payload).map((at) => `${r.msg_id} ${at}`))).toEqual(
        [],
      );
    });

    it('AG-1: fwcoach show and --dry-run print what ingest stored, field for field', async () => {
      const { dryRun, shown, uploaded, outcomes, deviceId } = shownUpload;
      const rows = await query<{
        msg_id: string;
        occurred_at: Date;
        device_id: string;
        harness: string;
        event_type: string;
        session_id: string | null;
        payload: unknown;
      }>(
        `select msg_id::text as msg_id, occurred_at, device_id, harness, event_type, session_id, payload
         from app.event where msg_id = any($1::uuid[])`,
        [shown.map((m) => m.msg_id)],
      );
      // ingest-mock stores the payload and columns taken from it. The envelope's
      // other fields are constants it does not keep.
      const expected = shown.map((m) => ({
        msg_id: m.msg_id,
        occurred_at: new Date(m.payload.occurred_at),
        device_id: deviceId,
        harness: m.payload.source.ide,
        event_type: m.payload.event_type,
        session_id: m.payload.session.session_id,
        payload: m.payload,
      }));
      const byId = (a: { msg_id: string }, b: { msg_id: string }) =>
        a.msg_id.localeCompare(b.msg_id);

      expect(new Set(outcomes.map((o) => o.kind))).toEqual(new Set(['accepted']));
      expect(shown.length).toBeGreaterThan(0);
      // show lists every event ingest accepted, and dry run predicted exactly those.
      expect(shown.map((m) => m.msg_id).sort()).toEqual([...uploaded].sort());
      expect(formatMessages(shown)).toBe(formatMessages(dryRun));
      expect(rows.sort(byId)).toStrictEqual(expected.sort(byId));
    });
    it.todo('BE-1: a replayed batch creates no duplicate rows');
    it.todo('BE-1: an oversized event arrives as event_rejected, and the rest of its batch lands');
  });

  describe('harnesses', () => {
    it.todo('AG-2: a Claude Code session with a subagent lands with the parent link set');
    it.todo('AG-3: Cursor IDE and Cursor Agent sessions land as two separate harnesses');
    it.todo('AG-4: Kiro credits land as credits, with their source and spend time');
    it.todo('AG-4: an installed but never-invoked skill shows as installed with zero invocations');
  });

  describe('rollups and cost', () => {
    it.todo('BE-3: daily rollups match the totals of the raw events');
    it.todo('BE-3: subagent tokens count inside the parent session and are broken out');
    it.todo('BE-4: cost is null with a reason when no rate exists, never zero');
    it.todo('BE-4: changing a price changes rollup cost and leaves raw events untouched');
    it.todo('BE-4: fleet health shows agent versions and ingest failure rates');
  });

  describe('access', () => {
    it.todo(
      'BE-2: a manager sees their subtree, including the team that moved in the reorg, only from the reorg date',
    );
    it.todo('BE-2: a non-manager gets 403 on another engineer');
    it.todo('BE-2: every individual view writes an access_log row an admin can read');
  });
});
