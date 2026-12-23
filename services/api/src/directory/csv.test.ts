import { fileURLToPath } from 'node:url';

import { generateOrg, rosterCsv } from '@fwcoach/testkit';
import { describe, expect, it } from 'vitest';

import { csvDirectorySource, parseRoster } from './csv.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/roster.synthetic.csv', import.meta.url));
const HEADER = 'employee_id,work_email,display_name,department_id,manager_id,effective_from';

describe('csvDirectorySource', () => {
  it('reads the synthetic roster, one record per person per effective date', async () => {
    const source = await csvDirectorySource(FIXTURE);
    const records = [];
    for await (const record of source.records()) records.push(record);

    expect(records).toHaveLength(7);
    expect(records[0]).toEqual({
      employeeId: 'csv-001',
      ssoSubject: null,
      workEmail: 'csv.lead@example.com',
      displayName: 'Sample, Alder',
      departmentId: 'csv-cc-100',
      managerId: null,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    });
    expect(records.filter((r) => r.employeeId === 'csv-005').map((r) => r.managerId)).toEqual([
      'csv-002',
      'csv-003',
    ]);
    expect(records[4]?.displayName).toBe('Ember "Em" Placeholder');
  });
});

describe('parseRoster', () => {
  it('reads back the roster testkit writes for the demo', () => {
    const people = generateOrg({
      seed: 5,
      departments: 3,
      levels: 2,
      engineersPerTeam: 3,
      reorgOn: new Date('2026-06-01T00:00:00Z'),
    });
    expect(parseRoster(rosterCsv(people))).toEqual(people);
  });

  it('prefers department_id and sso_subject when the export has them', () => {
    const [record] = parseRoster(
      `${HEADER},cost_center,sso_subject\ne1,e1@example.com,One,dept-1,,2026-01-01,cc-9,sub-1\n`,
    );
    expect(record).toMatchObject({ departmentId: 'dept-1', ssoSubject: 'sub-1' });
  });

  it('accepts a byte order mark, CRLF line ends and header case', () => {
    const text = `${String.fromCharCode(0xfeff)}${HEADER.toUpperCase()}\r\ne1,e1@example.com,One,dept-1,,2026-01-01\r\n`;
    expect(parseRoster(text)).toHaveLength(1);
  });

  it('names a missing column', () => {
    expect(() => parseRoster('employee_id,work_email\ne1,e1@example.com\n')).toThrow(
      /no display_name, manager_id, effective_from, cost_center column/,
    );
  });

  it('names the line and column of an empty required cell, never a value', () => {
    const text = `${HEADER}\ne1,e1@example.com,One,dept-1,,2026-01-01\ne2,,Two,dept-1,e1,2026-01-01\n`;
    expect(() => parseRoster(text)).toThrow('Roster line 3: work_email is empty.');
  });

  it('counts blank lines and quoted line breaks when it names a line', () => {
    const text = `${HEADER}\n\ne1,e1@example.com,"One\nTwo",dept-1,,2026-01-01\ne2,,Two,dept-1,e1,2026-01-01\n`;
    expect(() => parseRoster(text)).toThrow('Roster line 5: work_email is empty.');
  });

  it.each(['01/02/2026', '2026-13-01', '2026-1-1', '2026-02-30', '2026-04-31'])(
    'refuses the date %s',
    (date) => {
      expect(() => parseRoster(`${HEADER}\ne1,e1@example.com,One,dept-1,,${date}\n`)).toThrow(
        /Roster line 2: effective_from must be a date/,
      );
    },
  );

  it('refuses an empty file and an unclosed quote', () => {
    expect(() => parseRoster('')).toThrow(/Roster is empty/);
    expect(() => parseRoster(`${HEADER}\ne1,"e1@example.com,One\n`)).toThrow(/never closes/);
  });
});
