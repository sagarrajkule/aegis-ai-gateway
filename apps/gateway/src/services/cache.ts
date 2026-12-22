import { createHash } from "node:crypto";
import type {
  ChatCompletion,
  ChatCompletionRequest,
  ChatMessage,
  RoutingPolicy,
} from "@aegis/core";
import { messageText } from "@aegis/core";
import type { Redis } from "ioredis";
import type { Logger } from "../logger.js";
import { RedisUnavailableError, withRedisDeadline } from "../redis.js";
import type { Embedder } from "./embeddings.js";

const MAX_SEMANTIC_CHARS = 8000;

export interface CachedCompletion {
  completion: ChatCompletion;
  /** Catalog id of the model that produced the response. */
  model: string;
  provider: string;
  cachedAt: string;
}

export interface CacheLookup {
  entry: CachedCompletion;
  kind: "hit-exact" | "hit-semantic";
  similarity?: number;
}

export interface CacheScope {
  tenant: string;
  requestedModel: string;
  policy: RoutingPolicy;
  body: ChatCompletionRequest;
  /** Messages exactly as sent upstream (after PII redaction). */
  messages: ChatMessage[];
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Generation parameters that must match for a cached answer to be reusable. */
function paramsFingerprint(scope: CacheScope): Record<string, unknown> {
  const b = scope.body;
  return {
    tenant: scope.tenant,
    model: scope.requestedModel,
    policy: scope.policy,
    temperature: b.temperature ?? null,
    top_p: b.top_p ?? null,
    max_tokens: b.max_completion_tokens ?? b.max_tokens ?? null,
    stop: b.stop ?? null,
    tools: b.tools ?? null,
    tool_choice: b.tool_choice ?? null,
    response_format: b.response_format ?? null,
    seed: b.seed ?? null,
  };
}

export function exactCacheKey(scope: CacheScope): string {
  return sha256(JSON.stringify({ p: paramsFingerprint(scope), m: scope.messages }));
}

/** Two-tier cache: SHA-256 exact match, then Redis vector (HNSW, cosine) semantic match. */
export class ResponseCache {
  private semanticReady = false;
  private readonly indexName: string;
  private readonly prefix: string;

  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
    private readonly opts: {
      ttlSeconds: number;
      semanticEnabled: boolean;
      threshold: number;
      redisTimeoutMs?: number;
    },
    private readonly embedder: Embedder,
  ) {
    const tag = sha256(embedder.name).slice(0, 8);
    this.indexName = `aegis:semidx:${tag}:${embedder.dimensions}`;
    this.prefix = `aegis:sem:${tag}:`;
  }

  get semanticEnabled(): boolean {
    return this.semanticReady;
  }

  /** Creates the vector index if missing. Disables semantic caching if RediSearch is unavailable. */
  async init(): Promise<void> {
    if (!this.opts.semanticEnabled) return;
    try {
      await this.redis.call("FT.INFO", this.indexName);
      this.semanticReady = true;
    } catch (err) {
      const msg = (err as Error).message.toLowerCase();
      if (msg.includes("unknown command")) {
        this.logger.warn("Redis has no search module (use redis-stack); semantic cache disabled");
        return;
      }
      try {
        await this.redis.call(
          "FT.CREATE",
          this.indexName,
          "ON",
          "HASH",
          "PREFIX",
          "1",
          this.prefix,
          "SCHEMA",
          "scope",
          "TAG",
          "embedding",
          "VECTOR",
          "HNSW",
          "6",
          "TYPE",
          "FLOAT32",
          "DIM",
          String(this.embedder.dimensions),
          "DISTANCE_METRIC",
          "COSINE",
        );
        this.semanticReady = true;
      } catch (createErr) {
        if ((createErr as Error).message.includes("Index already exists"))
          this.semanticReady = true;
        else
          this.logger.warn(
            { err: (createErr as Error).message },
            "failed to create semantic index; semantic cache disabled",
          );
      }
    }
  }

  /** Semantic matching only sees text, so requests with other content or oversized prompts use exact caching only. */
  private semanticEligible(scope: CacheScope): boolean {
    return (
      this.semanticReady &&
      !scope.body.tools?.length &&
      // Tool calls and results are not embedded, so tool history would be invisible to matching.
      scope.messages.every((m) => m.role !== "tool" && !m.tool_calls?.length) &&
      scope.messages.every(
        (m) => !Array.isArray(m.content) || m.content.every((p) => p.type === "text"),
      ) &&
      this.embedText(scope.messages).length <= MAX_SEMANTIC_CHARS
    );
  }

  private embedText(messages: ChatMessage[]): string {
    return messages.map((m) => `${m.role}: ${messageText(m)}`).join("\n");
  }

  async lookup(scope: CacheScope, signal: AbortSignal): Promise<CacheLookup | null> {
    const exactKey = `aegis:cache:{${scope.tenant}}:${exactCacheKey(scope)}`;
    const raw = await this.deadline(() => this.redis.get(exactKey));
    if (raw) return { entry: JSON.parse(raw) as CachedCompletion, kind: "hit-exact" };
    if (!this.semanticEligible(scope)) return null;
    let vec: Float32Array;
    try {
      vec = await this.embedder.embed(this.embedText(scope.messages), signal);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, "semantic cache embedding failed");
      return null;
    }
    try {
      const scopeTag = sha256(JSON.stringify(paramsFingerprint(scope)));
      const res = (await this.deadline(() =>
        this.redis.call(
          "FT.SEARCH",
          this.indexName,
          `(@scope:{${scopeTag}})=>[KNN 1 @embedding $vec AS dist]`,
          "PARAMS",
          "2",
          "vec",
          Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength),
          "SORTBY",
          "dist",
          "RETURN",
          "2",
          "dist",
          "payload",
          "LIMIT",
          "0",
          "1",
          "DIALECT",
          "2",
        ),
      )) as [number, ...unknown[]];
      if (!res || res[0] === 0) return null;
      const fields = res[2] as string[];
      const map: Record<string, string> = {};
      for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
      const similarity = 1 - Number(map.dist);
      if (!(similarity >= this.opts.threshold) || !map.payload) return null;
      return {
        entry: JSON.parse(map.payload) as CachedCompletion,
        kind: "hit-semantic",
        similarity,
      };
    } catch (err) {
      if (err instanceof RedisUnavailableError) throw err;
      this.logger.warn({ err: (err as Error).message }, "semantic cache lookup failed");
      return null;
    }
  }

  private deadline<T>(op: () => Promise<T>): Promise<T> {
    return withRedisDeadline(this.redis, this.opts.redisTimeoutMs ?? 200, op);
  }

  async store(scope: CacheScope, entry: CachedCompletion): Promise<void> {
    const payload = JSON.stringify(entry);
    const hash = exactCacheKey(scope);
    await this.redis.set(
      `aegis:cache:{${scope.tenant}}:${hash}`,
      payload,
      "EX",
      this.opts.ttlSeconds,
    );
    if (!this.semanticEligible(scope)) return;
    const vec = await this.embedder.embed(
      this.embedText(scope.messages),
      AbortSignal.timeout(10_000),
    );
    const key = `${this.prefix}${hash}`;
    await this.redis
      .multi()
      .hset(key, {
        scope: sha256(JSON.stringify(paramsFingerprint(scope))),
        embedding: Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength),
        payload,
      })
      .expire(key, this.opts.ttlSeconds)
      .exec();
  }

  /** Deletes cached entries (all tenants when tenant is omitted). */
  async flush(tenant?: string): Promise<number> {
    let deleted = 0;
    const patterns = [tenant ? `aegis:cache:{${tenant}}:*` : "aegis:cache:*"];
    if (!tenant) patterns.push(`${this.prefix}*`);
    for (const match of patterns) {
      let cursor = "0";
      do {
        const [next, keys] = await this.redis.scan(cursor, "MATCH", match, "COUNT", 500);
        cursor = next;
        if (keys.length) deleted += await this.redis.unlink(...keys);
      } while (cursor !== "0");
    }
    return deleted;
  }
}
