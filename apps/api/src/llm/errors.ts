export class RateLimitedError extends Error {
  constructor(message = "Chat provider rate limit reached") {
    super(message);
    this.name = "RateLimitedError";
  }
}

/** The fallback model rejected an OpenAI-style tool transcript. */
export class ToolTranscriptRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolTranscriptRejectedError";
  }
}
