/** An error that should reach the client as a JSON response with this status. */
export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const notFound = (what) => new HttpError(404, 'not_found', `${what} was not found.`);
export const badRequest = (code, message, extra) => new HttpError(400, code, message, extra);
export const conflict = (code, message, extra) => new HttpError(409, code, message, extra);
