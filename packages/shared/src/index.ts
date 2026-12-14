export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details: unknown;
    requestId: string;
  };
}

export function apiErrorBody(input: {
  code: string;
  message: string;
  details?: unknown;
  requestId: string;
}): ApiErrorBody {
  return {
    error: {
      code: input.code,
      message: input.message,
      details: input.details ?? null,
      requestId: input.requestId,
    },
  };
}
