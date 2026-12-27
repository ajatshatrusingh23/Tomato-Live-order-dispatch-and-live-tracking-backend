/**
 * One error shape for every failure the API returns:
 *   { "error": { "code": "ILLEGAL_TRANSITION", "message": "...", "details": {...}, "request_id": "..." } }
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', message, details);
export const unauthenticated = (message = 'Missing or invalid bearer token') => new AppError(401, 'UNAUTHENTICATED', message);
export const forbidden = (message: string, code = 'FORBIDDEN', details?: unknown) => new AppError(403, code, message, details);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) => new AppError(409, code, message, details);
export const unprocessable = (code: string, message: string, details?: unknown) => new AppError(422, code, message, details);

export function errorBody(code: string, message: string, requestId: string, details?: unknown) {
  return { error: { code, message, ...(details === undefined ? {} : { details }), request_id: requestId } };
}
