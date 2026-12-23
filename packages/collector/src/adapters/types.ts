import type {
  CreditUsage,
  EditStats,
  EventType,
  Harness,
  InventorySkill,
  SessionKind,
  SkillScope,
  ToolDenial,
} from '@fwcoach/contracts';

/**
 * What an adapter knows about one thing that happened, before it becomes a v2
 * event. Adapters only describe facts from their harness. The normalizer adds
 * the device, source and envelope fields every event shares.
 */
export interface Observation {
  type: EventType;
  /** When it happened, from the harness's own record. Never `new Date()`. */
  occurredAt: string;
  /**
   * Stable identity of the source record, for example `[sessionId, lineNo]`.
   * Becomes the event ID, so it must be identical every time the same record
   * is read again. See `eventId` in contracts.
   */
  sourceKey: readonly (string | number)[];
  msg: string;
  session: {
    sessionId: string | null;
    conversationId?: string | null;
    promptId?: string | null;
    source?: string | null;
  };
  /**
   * Set when this happened inside a subagent run (ADR 0003). An orphan's
   * parent is missing: it has no parentSessionId and is its own session.
   */
  subagent?:
    | { parentSessionId: string; subagentId: string; orphan?: false }
    | { subagentId: string; orphan: true };
  model?: { name: string | null; id?: string | null };
  /** The harness version that wrote this record, when the record says. Overrides the context's. */
  harnessVersion?: string;
  /** Folder name only. The normalizer rejects anything with a separator. */
  repoName?: string | null;
  credits?: CreditUsage;
  /** Line counts of the file edit this tool call made. Counts only. */
  edit?: EditStats;
  /** The installed skills, on `inventory_snapshot` only. Goes out as `ext.fwcoach.skills`. */
  skills?: InventorySkill[];
  /** Scopes `skills` lists in full. Goes out as `ext.fwcoach.complete_skill_scopes`. */
  completeSkillScopes?: SkillScope[];
  /** Set when the event came from a background session. Goes out as `ext.fwcoach.session_kind`. */
  sessionKind?: SessionKind;
  /** On `tool_failed` for a denied call. Goes out as `ext.fwcoach.denial`. */
  denial?: ToolDenial;
  /** On `token_usage`: the API backend that served the request, as the harness names it. */
  apiProvider?: string;
  /** On `token_usage`: the response stream was aborted before it finished. */
  abortedMidStream?: boolean;
  data: Record<string, unknown>;
}

/** Where an adapter got to last time, so the next pass reads only new data. */
export type Cursor = Record<string, string | number>;

export interface DetectResult {
  installed: boolean;
  /** The storage layout found, for example "kiro-dir-v3" or "cursor-3.x". */
  formats: string[];
  /** Human-readable reasons something was skipped. Shown by `fwcoach status`. */
  warnings: string[];
}

export interface CollectContext {
  /** Cursor returned by the previous pass, or undefined on first run. */
  since: Cursor | undefined;
  signal: AbortSignal;
  /**
   * Stop after about this many observations and return a cursor that resumes
   * from there. The daemon sets it from the buffer's free space, so a history
   * bigger than the buffer, as on a first run, is read over several passes
   * instead of read at once and evicted (#176). An adapter may go past it by
   * one read step. Unset means no limit.
   */
  maxObservations?: number;
}

export interface CollectResult {
  observations: Observation[];
  cursor: Cursor;
}

/**
 * One per harness. Implementations live in adapters/<harness>/.
 *
 * Rules every adapter follows (see docs/architecture.md):
 * - Read only. Never write to, lock or migrate a harness's files. Open SQLite
 *   read-only and immutable, or copy it first.
 * - Detect formats, do not assume one. An unknown format is a warning in
 *   DetectResult, never a crash.
 * - A field the harness does not record is left out, not set to 0.
 * - No prompt text, response text, file paths or file contents in
 *   Observation.data. The policy check drops events that have them.
 */
export interface HarnessAdapter {
  readonly harness: Harness;
  /**
   * Where the daemon saves this adapter's cursor. Unset means
   * `<harness>:events`. Two adapters for one harness (sessions and the skill
   * inventory) need different keys, or one overwrites the other.
   */
  readonly cursorKey?: string;
  detect(): Promise<DetectResult>;
  collect(ctx: CollectContext): Promise<CollectResult>;
  /**
   * Format drift seen since the adapter was created. Counts and format key
   * names only, never values, so it can go in daemon_heartbeat (AG-1).
   */
  drift?(): DriftCounts;
}

/**
 * Records the adapter did not recognise. Parsing carries on past each one.
 *
 * Every number is cumulative since the adapter was created and only grows.
 * A heartbeat (AG-1) that wants drift per interval diffs two snapshots.
 */
export interface DriftCounts {
  unknownRecordTypes: number;
  unknownFields: number;
  /** Complete lines that were not JSON. A half-written last line is not counted. */
  unparsableLines: number;
  /**
   * Sightings of a name not kept because `names` was full (200 names). They
   * are still in the totals above.
   */
  namesDropped: number;
  /**
   * Per name, for example `record:new-type` or `field:usage.new_tokens`. A
   * type or key that is not a short identifier is `record:(other)` or
   * `field:<scope>.(other)`, so no transcript value is ever a name.
   */
  names: Record<string, number>;
}
