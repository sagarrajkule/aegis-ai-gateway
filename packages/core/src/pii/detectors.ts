import { digitsOnly, ipv4Valid, luhnValid, verhoeffValid } from "./validators.js";

export const PII_TYPES = [
  "API_KEY",
  "EMAIL",
  "CREDIT_CARD",
  "AADHAAR",
  "SSN",
  "PAN",
  "IP_ADDRESS",
  "PHONE",
  // Detected only by an optional model-based detector (PII_NER_URL), never by regex.
  "PERSON",
  "LOCATION",
] as const;
export type PiiType = (typeof PII_TYPES)[number];

export interface PiiEntity {
  type: PiiType;
  start: number;
  end: number;
  value: string;
}

interface Detector {
  type: PiiType;
  /** Lower number wins when matches overlap. */
  priority: number;
  pattern: RegExp;
  validate?: (match: string) => boolean;
}

const DETECTORS: Detector[] = [
  {
    type: "API_KEY",
    priority: 0,
    pattern: new RegExp(
      [
        String.raw`\bsk-(?:proj-|ant-(?:api\d{2}-)?|svcacct-)?[A-Za-z0-9_-]{20,}`,
        String.raw`\bag-(?:live|test)-[A-Za-z0-9]{20,}`,
        String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
        String.raw`\bgh[pousr]_[A-Za-z0-9]{36,}\b`,
        String.raw`\bgithub_pat_[A-Za-z0-9_]{40,}\b`,
        String.raw`\bAIza[0-9A-Za-z_-]{35}\b`,
        String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}\b`,
        String.raw`\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b`,
        String.raw`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
        String.raw`-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----`,
      ].join("|"),
      "g",
    ),
  },
  {
    type: "EMAIL",
    priority: 1,
    pattern:
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}\b/g,
  },
  {
    type: "CREDIT_CARD",
    priority: 2,
    pattern: /\b(?:\d[ -]?){12,18}\d\b/g,
    validate: (m) => {
      const d = digitsOnly(m);
      return d.length >= 13 && d.length <= 19 && /^[2-6]/.test(d) && luhnValid(d);
    },
  },
  {
    type: "AADHAAR",
    priority: 3,
    pattern: /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g,
    validate: (m) => verhoeffValid(digitsOnly(m)),
  },
  {
    type: "SSN",
    priority: 4,
    pattern: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
  },
  {
    type: "PAN",
    priority: 5,
    pattern: /\b[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z]\b/g,
  },
  {
    type: "IP_ADDRESS",
    priority: 6,
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    validate: ipv4Valid,
  },
  {
    type: "PHONE",
    priority: 7,
    pattern: new RegExp(
      [
        // International: +CC followed by 7-14 digits with optional separators.
        String.raw`\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d(?:[\s.-]?\d){6,13}\b`,
        // North American: (555) 123-4567 / 555-123-4567 / 555.123.4567
        String.raw`(?:\(\d{3}\)\s?|\b\d{3}[.-])\d{3}[.-]\d{4}\b`,
        // Indian mobile without country code.
        String.raw`\b[6-9]\d{9}\b`,
      ].join("|"),
      "g",
    ),
    validate: (m) => {
      const n = digitsOnly(m).length;
      return n >= 10 && n <= 15;
    },
  },
];

/** A value found by an external detector, redacted wherever it appears verbatim. */
export interface PiiTerm {
  type: PiiType;
  value: string;
}

/** Regex detectors win overlaps with terms (e.g. a name inside an email address). */
const TERM_PRIORITY = 100;

export function detectPii(
  text: string,
  types?: ReadonlySet<PiiType>,
  terms: readonly PiiTerm[] = [],
): PiiEntity[] {
  if (!text) return [];
  const candidates: Array<PiiEntity & { priority: number }> = [];
  for (const term of terms) {
    if (types && !types.has(term.type)) continue;
    for (let i = text.indexOf(term.value); i !== -1; i = text.indexOf(term.value, i + 1)) {
      candidates.push({
        type: term.type,
        start: i,
        end: i + term.value.length,
        value: term.value,
        priority: TERM_PRIORITY,
      });
    }
  }
  for (const det of DETECTORS) {
    if (types && !types.has(det.type)) continue;
    det.pattern.lastIndex = 0;
    for (const m of text.matchAll(det.pattern)) {
      const value = m[0];
      if (det.validate && !det.validate(value)) continue;
      const start = m.index ?? 0;
      candidates.push({
        type: det.type,
        start,
        end: start + value.length,
        value,
        priority: det.priority,
      });
    }
  }
  // Resolve overlaps: higher priority first, then longer match.
  candidates.sort(
    (a, b) => a.priority - b.priority || b.end - b.start - (a.end - a.start) || a.start - b.start,
  );
  const accepted: Array<PiiEntity & { priority: number }> = [];
  for (const c of candidates) {
    if (accepted.some((a) => c.start < a.end && a.start < c.end)) continue;
    accepted.push(c);
  }
  return accepted
    .sort((a, b) => a.start - b.start)
    .map(({ type, start, end, value }) => ({ type, start, end, value }));
}
