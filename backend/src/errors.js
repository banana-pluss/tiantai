export class ApiError extends Error {
  constructor(message, options = {}) {
    super(String(message || "接口失败"));
    this.name = "ApiError";
    this.status = Number(options.status) || 0;
    this.retryAfterMs = Number(options.retryAfterMs) || 0;
    this.payload = options.payload ?? null;
  }
}

export class SecurityVerificationError extends ApiError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "SecurityVerificationError";
  }
}
