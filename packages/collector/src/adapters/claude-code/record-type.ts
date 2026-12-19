/** Values of a transcript record's `type` that the adapter acts on. See docs/formats/claude-code.md. */
export const RecordType = {
  User: 'user',
  Assistant: 'assistant',
  System: 'system',
  /** A process exit record. Not a session end: a resumed session has several. */
  CostState: 'cost-state',
  /** Which API backend serves requests. No timestamp: it applies to the requests after it. */
  ApiRequestRoute: 'api-request-route',
} as const;
export type RecordType = (typeof RecordType)[keyof typeof RecordType];
