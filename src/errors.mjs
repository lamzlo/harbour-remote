export class Problem extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const notFound = () => new Problem(404, 'not_found', 'Resource unavailable.');
export const invalid = () => new Problem(400, 'invalid_request', 'Invalid request.');
export const busy = () => new Problem(503, 'busy', 'Capacity reached. Try a read again later.');
