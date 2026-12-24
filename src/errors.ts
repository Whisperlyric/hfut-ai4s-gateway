export class GatewayHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = 'gateway_error') {
    super(message);
    this.name = 'GatewayHttpError';
    this.status = status;
    this.code = code;
  }
}

/** The client went away; the request is dropped without being reported as a failure. */
export class RequestAbortedError extends Error {
  constructor(message = 'Client disconnected') {
    super(message);
    this.name = 'RequestAbortedError';
  }
}
