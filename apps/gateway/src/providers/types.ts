import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionRequest,
  ModelSpec,
  ProviderId,
} from "@aegis/core";

export interface ChatCallInput {
  model: ModelSpec;
  body: ChatCompletionRequest;
  signal: AbortSignal;
}

export interface EmbedResult {
  embeddings: number[][];
  promptTokens: number;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  isConfigured(): boolean;
  chat(input: ChatCallInput): Promise<ChatCompletion>;
  /**
   * Resolves once the upstream accepted the request (HTTP 2xx), so callers can fail over
   * on connection/status errors before any byte is sent to the client.
   */
  chatStream(input: ChatCallInput): Promise<AsyncIterable<ChatCompletionChunk>>;
  embed?(model: string, input: string[], signal: AbortSignal): Promise<EmbedResult>;
}

export class UpstreamError extends Error {
  constructor(
    readonly provider: ProviderId,
    /** HTTP status from upstream, or null for network/timeout errors. */
    readonly status: number | null,
    message: string,
    readonly upstreamBody?: unknown,
  ) {
    super(message);
  }

  /** Whether the failure says something about provider health (and is safe to retry elsewhere). */
  get retryable(): boolean {
    return (
      this.status === null ||
      this.status === 408 ||
      this.status === 409 ||
      this.status === 429 ||
      this.status >= 500
    );
  }
}
