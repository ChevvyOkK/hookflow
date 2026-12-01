import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** RFC 9457 problem details. `type` is a URN so it is stable and needs no hosted documentation page. */
export interface Problem {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  [extension: string]: unknown;
}

export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly slug: string,
    readonly title: string,
    detail?: string,
    readonly extensions: Record<string, unknown> = {},
  ) {
    super(detail ?? title);
  }
}

export const badRequest = (detail: string, ext?: Record<string, unknown>): ProblemError =>
  new ProblemError(400, 'bad-request', 'Bad request', detail, ext);
export const unauthorized = (detail = 'Authentication is required'): ProblemError =>
  new ProblemError(401, 'unauthorized', 'Unauthorized', detail);
export const forbidden = (detail = 'Your role does not allow this action'): ProblemError =>
  new ProblemError(403, 'forbidden', 'Forbidden', detail);
export const notFound = (what = 'resource'): ProblemError =>
  new ProblemError(404, 'not-found', 'Not found', `The ${what} does not exist`);
export const conflict = (detail: string): ProblemError =>
  new ProblemError(409, 'conflict', 'Conflict', detail);
export const unprocessable = (
  slug: string,
  detail: string,
  ext?: Record<string, unknown>,
): ProblemError => new ProblemError(422, slug, 'Unprocessable content', detail, ext);

export function sendProblem(
  req: FastifyRequest,
  reply: FastifyReply,
  problem: Problem,
): FastifyReply {
  return reply
    .code(problem.status)
    .type('application/problem+json')
    .send({ instance: req.url, ...problem });
}

const TITLES: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  404: 'Not found',
  405: 'Method not allowed',
  413: 'Payload too large',
  415: 'Unsupported media type',
  429: 'Too many requests',
};

export function registerProblemHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) =>
    sendProblem(req, reply, {
      type: 'urn:hookflow:problem:not-found',
      title: 'Not found',
      status: 404,
      detail: `No route for ${req.method} ${req.url.split('?')[0]}`,
    }),
  );

  app.setErrorHandler((err: FastifyError | ProblemError, req, reply) => {
    if (err instanceof ProblemError) {
      return sendProblem(req, reply, {
        type: `urn:hookflow:problem:${err.slug}`,
        title: err.title,
        status: err.status,
        detail: err.message,
        ...err.extensions,
      });
    }
    const fastifyErr = err as FastifyError;
    if (Array.isArray(fastifyErr.validation)) {
      return sendProblem(req, reply, {
        type: 'urn:hookflow:problem:validation',
        title: 'Validation failed',
        status: 400,
        detail: 'The request does not match the schema',
        errors: fastifyErr.validation.map((v) => ({
          in: fastifyErr.validationContext,
          path: v.instancePath || '/',
          message: v.message,
        })),
      });
    }
    const status = fastifyErr.statusCode;
    if (status && status >= 400 && status < 500) {
      return sendProblem(req, reply, {
        type: `urn:hookflow:problem:${fastifyErr.code?.toLowerCase() ?? 'client-error'}`,
        title: TITLES[status] ?? 'Client error',
        status,
        detail: fastifyErr.message,
      });
    }
    req.log.error({ err }, 'unhandled error');
    return sendProblem(req, reply, {
      type: 'urn:hookflow:problem:internal',
      title: 'Internal server error',
      status: 500,
    });
  });
}
