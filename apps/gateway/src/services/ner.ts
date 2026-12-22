import type { PiiTerm, PiiType, PiiVault } from "@aegis/core";
import { GatewayError } from "../errors.js";
import type { Deps } from "../types.js";

/** Entities requested from the detector, mapped to gateway PII types. */
const ENTITY_MAP: Record<string, PiiType> = { PERSON: "PERSON", LOCATION: "LOCATION" };

interface AnalyzerResult {
  entity_type: string;
  start: number;
  end: number;
  score: number;
}

export class NerUnavailableError extends Error {}

/**
 * Optional model-based PII detector for names and locations, which regexes cannot find.
 * Speaks the Microsoft Presidio Analyzer API (`POST /analyze`); any service implementing the
 * same request/response shape works. Values it finds are added to the request's PII vault.
 */
export class NerDetector {
  private readonly entities: string[];

  constructor(
    private readonly url: string,
    private readonly opts: {
      timeoutMs: number;
      minScore: number;
      language: string;
      types?: ReadonlySet<PiiType>;
    },
  ) {
    this.entities = Object.keys(ENTITY_MAP).filter(
      (e) => !opts.types || opts.types.has(ENTITY_MAP[e]!),
    );
  }

  /** False when PII_ENTITY_TYPES leaves nothing for this detector to find. */
  get enabled(): boolean {
    return this.entities.length > 0;
  }

  async detect(texts: string[], signal?: AbortSignal): Promise<PiiTerm[]> {
    const unique = [...new Set(texts.filter((t) => t.trim()))];
    if (!unique.length || !this.enabled) return [];
    const timeout = AbortSignal.timeout(this.opts.timeoutMs);
    const results = await Promise.all(
      unique.map(async (text) => {
        let found: AnalyzerResult[];
        try {
          const res = await fetch(`${this.url.replace(/\/$/, "")}/analyze`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              text,
              language: this.opts.language,
              entities: this.entities,
              score_threshold: this.opts.minScore,
            }),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json: unknown = await res.json();
          if (!Array.isArray(json)) throw new Error("unexpected analyzer response");
          found = json as AnalyzerResult[];
        } catch (err) {
          throw new NerUnavailableError(`PII detector unavailable: ${(err as Error).message}`);
        }
        // Presidio offsets are Python code-point indices, so slice by code points.
        const chars = [...text];
        return found.flatMap((r): PiiTerm[] => {
          const type = ENTITY_MAP[r.entity_type];
          if (!type || r.score < this.opts.minScore) return [];
          const value = chars.slice(r.start, r.end).join("");
          return value.trim() ? [{ type, value }] : [];
        });
      }),
    );
    return results.flat();
  }
}

/**
 * Runs the optional detector over `texts` and adds what it finds to `vault`. On failure the
 * request continues with regex-only redaction, unless PII_NER_FAIL_CLOSED is set.
 */
export async function addModelDetectedPii(
  deps: Pick<Deps, "ner" | "config" | "logger" | "metrics">,
  vault: PiiVault,
  texts: string[],
  ctx: { requestId: string; signal?: AbortSignal },
): Promise<void> {
  if (!deps.ner?.enabled) return;
  try {
    vault.addTerms(await deps.ner.detect(texts, ctx.signal));
    deps.metrics.nerRequests.inc({ outcome: "ok" });
  } catch (err) {
    if (!(err instanceof NerUnavailableError)) throw err;
    deps.metrics.nerRequests.inc({ outcome: "error" });
    deps.logger.warn(
      { err: err.message, requestId: ctx.requestId, failClosed: deps.config.PII_NER_FAIL_CLOSED },
      "model-based PII detector failed",
    );
    if (deps.config.PII_NER_FAIL_CLOSED)
      throw new GatewayError(
        503,
        "PII detection is temporarily unavailable.",
        "service_unavailable",
        "pii_detector_unavailable",
        { "retry-after": "5" },
      );
  }
}
