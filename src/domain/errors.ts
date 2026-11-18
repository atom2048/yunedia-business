/** Unified API error (API_SPEC.md §5). `code` is a stable,
 * machine-readable identifier; messages never leak internals or the
 * existence of other tenants' data. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const err = {
  unauthenticated: () => new ApiError(401, "unauthenticated", "Authentication is required."),
  forbidden: () => new ApiError(403, "forbidden", "You do not have permission to perform this action."),
  notFound: (what = "resource") =>
    new ApiError(404, `${what}_not_found`, "The requested resource was not found."),
  validation: (message: string) => new ApiError(400, "validation_error", message),
  conflict: (code: string, message: string) => new ApiError(409, code, message),
  confirmationRequired: (what: string) =>
    new ApiError(400, "confirmation_required", `This action requires explicit confirmation: ${what}.`),
  rateLimited: () => new ApiError(429, "rate_limited", "Too many requests. Please retry later."),
  fairUseLimit: (message: string) => new ApiError(429, "fair_use_limit_exceeded", message),
};
