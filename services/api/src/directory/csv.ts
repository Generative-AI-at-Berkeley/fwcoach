import { readFile } from 'node:fs/promises';

import type { DirectoryRecord } from '@fwcoach/contracts';

import { recordsSource, type DirectorySource } from './source.js';

/**
 * The roster as a CSV export. One line per person per effective date: a
 * person who changed manager appears once for each manager.
 *
 * Required columns: employee_id, work_email, display_name, manager_id (empty
 * for the top of the tree), effective_from (YYYY-MM-DD), and department_id
 * or cost_center. Optional: sso_subject. Other columns are never read.
 *
 * Errors name the line and the column, never a value: a roster holds names
 * and emails, and error text ends up in logs.
 */
export async function csvDirectorySource(path: string): Promise<DirectorySource> {
  return recordsSource(`csv:${path}`, parseRoster(await readFile(path, 'utf8')));
}

const Column = {
  EmployeeId: 'employee_id',
  WorkEmail: 'work_email',
  DisplayName: 'display_name',
  ManagerId: 'manager_id',
  EffectiveFrom: 'effective_from',
  DepartmentId: 'department_id',
  CostCenter: 'cost_center',
  SsoSubject: 'sso_subject',
} as const;
type Column = (typeof Column)[keyof typeof Column];

/** Byte order mark. Spreadsheet exports put one at the start of the file. */
const BOM = String.fromCharCode(0xfeff);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function parseRoster(text: string): DirectoryRecord[] {
  const [header, ...rows] = parseCsv(text);
  if (header === undefined) throw new Error('Roster is empty. Export it again with a header line.');

  const columns = header.cells.map((name) => name.trim().toLowerCase());
  const missing = requiredColumns(columns).filter((name) => !columns.includes(name));
  if (missing.length > 0) {
    throw new Error(`Roster has no ${missing.join(', ')} column. Check the export's header line.`);
  }

  return rows.map(({ cells, line }) => {
    const cell = (name: Column) => cells[columns.indexOf(name)]?.trim() ?? '';
    const required = (name: Column) => {
      const value = cell(name);
      if (value === '') throw new Error(`Roster line ${String(line)}: ${name} is empty.`);
      return value;
    };
    return toRecord(cell, required, line);
  });
}

/**
 * The one place roster columns become a DirectoryRecord. The sample roster
 * has no SSO subject and no department ID, so the subject stays null (auth
 * falls back to work email) and cost center stands in for department. Change
 * this function when Freshworks confirms the real columns.
 */
function toRecord(
  cell: (name: Column) => string,
  required: (name: Column) => string,
  line: number,
): DirectoryRecord {
  const date = parseUtcDay(required(Column.EffectiveFrom));
  if (date === null) {
    throw new Error(`Roster line ${String(line)}: effective_from must be a date like 2026-01-31.`);
  }
  const departmentId = cell(Column.DepartmentId) || cell(Column.CostCenter);
  if (departmentId === '') {
    throw new Error(`Roster line ${String(line)}: department_id and cost_center are both empty.`);
  }
  return {
    employeeId: required(Column.EmployeeId),
    ssoSubject: cell(Column.SsoSubject) || null,
    workEmail: required(Column.WorkEmail).toLowerCase(),
    displayName: required(Column.DisplayName),
    departmentId,
    managerId: cell(Column.ManagerId) || null,
    effectiveFrom: date,
  };
}

function requiredColumns(present: readonly string[]): Column[] {
  const department = present.includes(Column.DepartmentId)
    ? Column.DepartmentId
    : Column.CostCenter;
  return [
    Column.EmployeeId,
    Column.WorkEmail,
    Column.DisplayName,
    Column.ManagerId,
    Column.EffectiveFrom,
    department,
  ];
}

/** Midnight UTC of a YYYY-MM-DD day, or null when the text is not a real day. */
export function parseUtcDay(text: string): Date | null {
  const date = new Date(`${text}T00:00:00Z`);
  // Date rolls 2026-02-30 over to 2026-03-02, which would move a manager edge.
  if (!DAY.test(text) || Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10) === text ? date : null;
}

/** One CSV record and the file line it starts on, for error messages. */
interface CsvRow {
  cells: string[];
  line: number;
}

/**
 * RFC 4180: quoted fields may hold commas, line breaks and doubled quotes.
 * Skips blank lines and a leading byte order mark, which spreadsheet exports add.
 */
function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  const endRow = () => {
    row.push(field);
    field = '';
    if (row.some((value) => value.trim() !== '')) rows.push({ cells: row, line: rowLine });
    row = [];
    rowLine = line;
  };

  const input = text.startsWith(BOM) ? text.slice(1) : text;
  for (let i = 0; i < input.length; i += 1) {
    const char = input.charAt(i);
    if (char === '\n') line += 1;
    if (quoted) {
      if (char !== '"') field += char;
      else if (input.charAt(i + 1) === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') endRow();
    else if (char !== '\r') field += char;
  }
  if (quoted) throw new Error('Roster has a quoted field that never closes. Export it again.');
  endRow();
  return rows;
}
