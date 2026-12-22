import type { OpenAIErrorBody } from "@aegis/core";

export type ErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "rate_limit_error"
  | "insufficient_quota"
  | "api_error"
  | "upstream_error"
  | "service_unavailable";

/** Errors surfaced to clients in the OpenAI error envelope. */
export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly type: ErrorType,
    readonly code: string | null = null,
    readonly headers: Record<string, string> = {},
    readonly param: string | null = null,
  ) {
    super(message);
  }

  toJSON(): OpenAIErrorBody {
    return {
      error: { message: this.message, type: this.type, code: this.code, param: this.param },
    };
  }
}

export const errors = {
  badRequest: (message: string, code = "invalid_request", param: string | null = null) =>
    new GatewayError(400, message, "invalid_request_error", code, {}, param),
  unauthorized: (message = "Invalid or missing API key.") =>
    new GatewayError(401, message, "authentication_error", "invalid_api_key"),
  forbidden: (message: string, code = "forbidden") =>
    new GatewayError(403, message, "permission_error", code),
  notFound: (message: string, code = "not_found") =>
    new GatewayError(404, message, "not_found_error", code),
};

export function errorBody(err: GatewayError): OpenAIErrorBody {
  return err.toJSON();
}
