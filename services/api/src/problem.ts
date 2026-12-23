import { api } from '@fwcoach/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';

/**
 * Every `detail` this API sends, in one place so a test can hold them all to
 * AGENTS.md section 3: say what broke, then what to do. They are shown to
 * people, so they never name hosts, tables or anyone else's ID.
 */
export const ProblemDetail = {
  ServerError:
    'Something went wrong on our side. Try again in a minute, and quote the request ID if it keeps failing.',
  BadRequest: 'The request could not be read. Check it against docs/api.md and send it again.',
  NoRoute: 'No such route. See docs/api.md for the paths this API serves.',
  NotSignedIn: 'You are not signed in. Sign in and try again.',
  SignInDeparted:
    'Sign-in refused: the directory lists you as having left the company. If you still work here, ask for the next roster export to include you.',
  SignInEmailNotVerified:
    'Sign-in refused: the directory has no SSO subject for you, and your token does not set email_verified to true. Verify your email with your identity provider, or ask for your SSO subject to be added to the roster export.',
  DateRange:
    'Invalid date range. Send from and to as YYYY-MM-DD, with from before to and at most 366 days apart.',
  Cursor:
    'Invalid cursor. Send the nextCursor from the previous page unchanged, or leave it out for the first page.',
  Explain: 'Invalid explain. Send explain as true or false, or leave it out.',
  ReportRange: 'Invalid date range. Send from and to as YYYY-MM-DD, with from before to.',
  FleetRange:
    'Invalid date range. Send from and to as YYYY-MM-DD, with from before to. Leave both out for the last 7 days.',
  OrgQuery:
    'Invalid query. Send from and to as YYYY-MM-DD with from before to, and explain as true or false.',
  LeaderQuery:
    'Invalid query. Send from and to as YYYY-MM-DD with from before to, depth as a whole number from 1, and explain as true or false.',
  ReportsUnavailable:
    'Reports are unavailable because the database is not fully set up. Ask a platform admin to run the database migrations.',
  SkillAdoptionUnavailable:
    'Skill adoption is unavailable because the database is not fully set up. Ask a platform admin to run the database migrations.',
  PracticeHealthUnavailable:
    'Practice health is unavailable because the database is not fully set up. Ask a platform admin to run the database migrations.',
  RuleCatalogMissing:
    'No practice rules are installed, so nothing has been evaluated. Ask a platform admin to install the rule catalog.',
  NoReports:
    'You have no reports for these dates, so there is nothing to show. Pick dates when people reported to you, or ask a platform admin for access.',
  OrgOutOfScope:
    'You cannot view this org unit for these dates. You can view an org unit when people in it report to you. Check the link and dates, or ask a platform admin for access.',
  OrgNotFound: 'No org unit has that ID. Check the link.',
  LeaderOutOfScope:
    'You cannot view this leader for these dates. You can view yourself and leaders who report to you. Check the link and dates, or ask a platform admin for access.',
  LeaderNotFound: 'No leader has that ID. Check the link.',
  EngineerId: 'Invalid engineer ID. Check the link.',
  EngineerForbidden:
    'You cannot view this engineer for these dates. You can view yourself, and people who reported to you on the last day of the range.',
  EngineerNotFound: 'No engineer has that ID. Check the link.',
  NotInDirectory:
    'You are not in the directory, so there is nothing to show. Ask a platform admin to check the roster.',
  AccessLogAdminOnly:
    'Only platform admins can read the access log. Ask a platform admin if you need an entry from it.',
  AccessLogSubject: 'Invalid subject. Send one engineer ID.',
  FleetAdminOnly:
    'Only platform admins can view fleet health. Ask a platform admin if you need fleet numbers.',
} as const;
export type ProblemDetail = (typeof ProblemDetail)[keyof typeof ProblemDetail];

/** `requestId` matches the X-Request-ID header and the log line, so a reported error can be found. */
export function problem(
  reply: FastifyReply,
  status: number,
  detail: ProblemDetail,
  type?: api.ProblemType,
) {
  return send(reply, status, detail, type);
}

// Only the error handler sends a detail from outside the catalogue: Fastify's own 4xx message.
function send(reply: FastifyReply, status: number, detail: string, type?: api.ProblemType) {
  return reply
    .status(status)
    .type(api.PROBLEM_CONTENT_TYPE)
    .send(
      type === undefined
        ? api.problem(status, detail, reply.request.id)
        : api.typedProblem(type, status, detail, reply.request.id),
    );
}

/**
 * Every error and unknown route answers problem+json. Fastify's own 4xx
 * errors (bad JSON, body too large, rate limited) carry a message written for
 * the caller, so it is passed through. A 5xx message can carry SQL or a stack,
 * so it is logged with the request id and never sent.
 */
export function useProblemHandlers(app: FastifyInstance, notFoundDetail: ProblemDetail): void {
  app.setErrorHandler((error, request, reply) => {
    const code = (error as { statusCode?: unknown }).statusCode;
    const status = typeof code === 'number' && code >= 400 && code < 600 ? code : 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
      return problem(reply, status, ProblemDetail.ServerError);
    }
    if (error instanceof Error) return send(reply, status, error.message);
    return problem(reply, status, ProblemDetail.BadRequest);
  });
  app.setNotFoundHandler((_request, reply) => problem(reply, 404, notFoundDetail));
}
