import { detectPii, type PiiEntity, type PiiTerm, type PiiType } from "./detectors.js";

const PLACEHOLDER_RE = /\[([A-Z][A-Z_]*_\d+)\]/gi;
/** Longest placeholder we ever emit, e.g. "[IP_ADDRESS_12345]". Used to bound stream buffering. */
export const MAX_PLACEHOLDER_LENGTH = 24;

/**
 * Per-request, in-memory mapping between placeholders and original values.
 * Never persisted: lives only for the lifetime of a single request.
 */
export class PiiVault {
  private readonly byPlaceholder = new Map<string, string>();
  private readonly byValue = new Map<string, string>();
  private readonly counters = new Map<PiiType, number>();
  private readonly typeCounts = new Map<PiiType, number>();
  private terms: PiiTerm[] = [];

  constructor(private readonly types?: ReadonlySet<PiiType>) {}

  get size(): number {
    return this.byPlaceholder.size;
  }

  /** Number of redacted occurrences per type (counts repeats). */
  get stats(): Record<string, number> {
    return Object.fromEntries(this.typeCounts);
  }

  get entityTypes(): PiiType[] {
    return [...this.typeCounts.keys()];
  }

  /** Adds values found by an external (model-based) detector; call before `redact`. */
  addTerms(terms: readonly PiiTerm[]): void {
    const seen = new Set(this.terms.map((t) => t.value));
    for (const t of terms) {
      const value = t.value.trim();
      if (value.length < 2 || seen.has(value)) continue;
      seen.add(value);
      this.terms.push({ type: t.type, value });
    }
  }

  detect(text: string): PiiEntity[] {
    return detectPii(text, this.types, this.terms);
  }

  redact(text: string): string {
    const entities = this.detect(text);
    if (entities.length === 0) return text;
    let out = "";
    let cursor = 0;
    for (const e of entities) {
      out += text.slice(cursor, e.start) + this.placeholderFor(e.type, e.value);
      cursor = e.end;
      this.typeCounts.set(e.type, (this.typeCounts.get(e.type) ?? 0) + 1);
    }
    return out + text.slice(cursor);
  }

  restore(text: string): string {
    if (this.byPlaceholder.size === 0 || !text) return text;
    return text.replace(PLACEHOLDER_RE, (full, key: string) => {
      return this.byPlaceholder.get(key.toUpperCase()) ?? full;
    });
  }

  private placeholderFor(type: PiiType, value: string): string {
    const existing = this.byValue.get(value);
    if (existing) return `[${existing}]`;
    const n = (this.counters.get(type) ?? 0) + 1;
    this.counters.set(type, n);
    const key = `${type}_${n}`;
    this.byPlaceholder.set(key, value);
    this.byValue.set(value, key);
    return `[${key}]`;
  }
}

/**
 * Re-hydrates placeholders inside a token stream. Placeholders may be split across
 * chunks ("[EMA" + "IL_1]"), so a possible partial placeholder suffix is held back
 * until it either completes or provably isn't one.
 */
export class StreamRehydrator {
  private pending = "";

  constructor(private readonly vault: PiiVault) {}

  push(delta: string): string {
    if (this.vault.size === 0) return delta;
    this.pending += delta;
    const holdFrom = partialPlaceholderStart(this.pending);
    const ready = this.pending.slice(0, holdFrom);
    this.pending = this.pending.slice(holdFrom);
    return this.vault.restore(ready);
  }

  flush(): string {
    const rest = this.vault.restore(this.pending);
    this.pending = "";
    return rest;
  }
}

function partialPlaceholderStart(text: string): number {
  const open = text.lastIndexOf("[");
  if (open === -1) return text.length;
  const tail = text.slice(open);
  if (tail.includes("]")) return text.length;
  if (tail.length >= MAX_PLACEHOLDER_LENGTH) return text.length;
  return /^\[[A-Za-z_]*\d*$/.test(tail) ? open : text.length;
}
