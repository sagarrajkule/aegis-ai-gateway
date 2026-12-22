import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const envExample = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");

describe(".env.example", () => {
  it("has no inline comment after an empty value (Docker Compose reads it as the value)", () => {
    const offending = envExample.split("\n").filter((line) => /^[A-Z0-9_]+=\s+#/.test(line));
    expect(offending).toEqual([]);
  });

  it("is a valid gateway configuration as copied", () => {
    expect(() => loadConfig(parseEnv(envExample) as NodeJS.ProcessEnv)).not.toThrow();
  });
});
