"""Builds docs/AegisAI-Gateway-Overview.pptx. Run: pip install python-pptx && python3 scripts/presentation/build_deck.py"""

from pathlib import Path

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import PP_ALIGN
from pptx.util import Emu, Inches, Pt

NAVY = RGBColor(0x0F, 0x17, 0x2A)
TEAL = RGBColor(0x14, 0xB8, 0xA6)
SLATE = RGBColor(0x33, 0x41, 0x55)
LIGHT = RGBColor(0xF1, 0xF5, 0xF9)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)
OUT = Path(__file__).resolve().parents[2] / "docs" / "AegisAI-Gateway-Overview.pptx"

prs = Presentation()
prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
BLANK = prs.slide_layouts[6]


def text(slide, x, y, w, h, lines, size=18, color=SLATE, bold=False, align=PP_ALIGN.LEFT):
    tf = slide.shapes.add_textbox(x, y, w, h).text_frame
    tf.word_wrap = True
    for i, line in enumerate([lines] if isinstance(lines, str) else lines):
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = align
        p.space_after = Pt(8)
        r = p.add_run()
        r.text = line
        r.font.size, r.font.color.rgb, r.font.bold, r.font.name = Pt(size), color, bold, "Calibri"
    return tf


def box(slide, x, y, w, h, title, body=None, fill=LIGHT, fg=NAVY):
    s = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, x, y, w, h)
    s.fill.solid()
    s.fill.fore_color.rgb = fill
    s.line.color.rgb = TEAL
    s.adjustments[0] = 0.08
    tf = s.text_frame
    tf.word_wrap = True
    p = tf.paragraphs[0]
    p.alignment = PP_ALIGN.CENTER
    r = p.add_run()
    r.text = title
    r.font.size, r.font.bold, r.font.color.rgb = Pt(16), True, fg
    if body:
        p = tf.add_paragraph()
        p.alignment = PP_ALIGN.CENTER
        r = p.add_run()
        r.text = body
        r.font.size, r.font.color.rgb = Pt(12), fg
    return s


def arrow(slide, x1, y1, x2, y2):
    c = slide.shapes.add_connector(1, x1, y1, x2, y2)
    c.line.color.rgb = TEAL
    c.line.width = Pt(2)
    c.line._get_or_add_ln().append(
        c.line._get_or_add_ln().makeelement(
            "{http://schemas.openxmlformats.org/drawingml/2006/main}tailEnd", {"type": "triangle"}
        )
    )


def slide(title, subtitle=None):
    s = prs.slides.add_slide(BLANK)
    bar = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, prs.slide_width, Inches(1.1))
    bar.fill.solid()
    bar.fill.fore_color.rgb = NAVY
    bar.line.fill.background()
    text(s, Inches(0.5), Inches(0.2), Inches(12), Inches(0.8), title, 30, WHITE, True)
    if subtitle:
        text(s, Inches(0.5), Inches(1.25), Inches(12.3), Inches(0.6), subtitle, 16, TEAL, True)
    return s


def bullets(s, items, top=1.9, size=18):
    text(s, Inches(0.6), Inches(top), Inches(12.1), Inches(7.5 - top - 0.3), [f"•  {i}" for i in items], size)


def table(s, rows, top=1.9, widths=None, size=13):
    n, m = len(rows), len(rows[0])
    t = s.shapes.add_table(n, m, Inches(0.5), Inches(top), Inches(12.3), Inches(0.4 * n)).table
    for j, w in enumerate(widths or [12.3 / m] * m):
        t.columns[j].width = Emu(int(Inches(w)))
    for i, row in enumerate(rows):
        for j, val in enumerate(row):
            cell = t.cell(i, j)
            cell.text = val
            para = cell.text_frame.paragraphs[0]
            para.runs[0].font.size = Pt(size)
            para.runs[0].font.bold = i == 0
            para.runs[0].font.color.rgb = WHITE if i == 0 else SLATE
            cell.fill.solid()
            cell.fill.fore_color.rgb = NAVY if i == 0 else (LIGHT if i % 2 else WHITE)


# 1. Title
s = prs.slides.add_slide(BLANK)
bg = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, prs.slide_width, prs.slide_height)
bg.fill.solid()
bg.fill.fore_color.rgb = NAVY
bg.line.fill.background()
text(s, Inches(0.8), Inches(2.3), Inches(11.7), Inches(1.2), "AegisAI Gateway", 54, WHITE, True)
text(s, Inches(0.8), Inches(3.5), Inches(11.7), Inches(1.5),
     "OpenAI-compatible AI gateway and control plane: PII redaction, two-tier caching, "
     "cost-aware routing, failover and real-time telemetry", 22, TEAL)
text(s, Inches(0.8), Inches(5.6), Inches(11.7), Inches(0.6), "Sagar Rajkule  ·  github.com/sagarrajkule/aegis-ai-gateway", 16, LIGHT)

# 2. Problem
s = slide("The problem", "Apps that call LLM providers directly hit three production bottlenecks")
for i, (t, b) in enumerate([
    ("Data leaks", "Prompts carry emails, phone numbers, card numbers and names straight to third-party APIs"),
    ("Cost spirals", "Repeated and rephrased questions are paid for again and again"),
    ("Outages break UX", "Provider 429 / 503 errors surface directly to end users"),
]):
    box(s, Inches(0.6 + i * 4.15), Inches(2.3), Inches(3.9), Inches(2.6), t, b)
text(s, Inches(0.6), Inches(5.4), Inches(12), Inches(1),
     "AegisAI sits between applications and providers. Clients change only the base URL and API key.", 18, NAVY, True)

# 3. Architecture
s = slide("Architecture", "Three services, two data stores")
box(s, Inches(0.4), Inches(3.0), Inches(2.2), Inches(1.3), "Client apps", "OpenAI SDKs")
box(s, Inches(3.4), Inches(2.6), Inches(3.0), Inches(2.1), "Gateway (Hono)", "auth · PII · cache · routing · limits · budgets · failover", NAVY, WHITE)
box(s, Inches(7.3), Inches(1.6), Inches(2.6), Inches(1.2), "OpenAI / Anthropic / Gemini")
box(s, Inches(7.3), Inches(3.2), Inches(2.6), Inches(1.2), "Redis Stack", "limits · cache · stream")
box(s, Inches(7.3), Inches(4.8), Inches(2.6), Inches(1.2), "Postgres", "keys · request logs")
box(s, Inches(10.6), Inches(3.2), Inches(2.4), Inches(1.2), "Worker", "stream → Postgres")
box(s, Inches(10.6), Inches(4.8), Inches(2.4), Inches(1.2), "Dashboard (Next.js)", "admin · playground · sandbox")
arrow(s, Inches(2.6), Inches(3.65), Inches(3.4), Inches(3.65))
arrow(s, Inches(6.4), Inches(3.2), Inches(7.3), Inches(2.2))
arrow(s, Inches(6.4), Inches(3.7), Inches(7.3), Inches(3.8))
arrow(s, Inches(6.4), Inches(4.2), Inches(7.3), Inches(5.4))
arrow(s, Inches(9.9), Inches(3.8), Inches(10.6), Inches(3.8))
arrow(s, Inches(10.6), Inches(4.2), Inches(9.9), Inches(5.2))
text(s, Inches(0.4), Inches(6.3), Inches(12.5), Inches(0.8),
     "pnpm monorepo · TypeScript · apps/gateway, apps/worker, apps/dashboard · packages/core (pure logic), packages/db", 14)

# 4. Request flow
s = slide("Life of a chat request", "POST /v1/chat/completions")
steps = ["Auth virtual key", "Rate limit + budget hold", "Redact PII", "Cache lookup", "Route + call provider", "Restore PII + stream", "Settle cost + telemetry"]
for i, st in enumerate(steps):
    x = Inches(0.35 + i * 1.83)
    box(s, x, Inches(2.6), Inches(1.6), Inches(1.5), f"{i + 1}", st)
    if i < len(steps) - 1:
        arrow(s, x + Inches(1.6), Inches(3.35), x + Inches(1.83), Inches(3.35))
bullets(s, [
    "Failover tries backup models when a provider errors; per-provider circuit breakers skip known-bad providers",
    "Response headers (x-aegis-*) expose cache status, routed model, PII count, failovers and cost",
], top=4.6, size=16)

# 5. PII
s = slide("Zero-trust PII protection", "Providers never see raw personal data")
table(s, [
    ["Mode", "Behaviour"],
    ["redact-and-restore (default)", "Replace with placeholders like [EMAIL_1]; put the real values back in the answer"],
    ["redact-only", "Replace and leave placeholders in the answer"],
    ["block", "Reject the request with 400 pii_detected"],
    ["off", "Pass through unchanged"],
], widths=[3.6, 8.7], size=14)
bullets(s, [
    "Regex + validators for emails, phones, cards (Luhn), national IDs, IPs, API keys",
    "Streams hold back a placeholder split across chunks ([EMA + IL_1]) until it is complete",
    "Optional Presidio model detects names and places (PII_NER_URL), about 7 ms extra",
], top=4.3, size=16)

# 6. Cache & routing
s = slide("Cost and latency", "Two-tier cache and cost-aware routing")
box(s, Inches(0.6), Inches(2.0), Inches(5.8), Inches(2.0), "Exact cache", "Hash of the normalised request · ~1.2 ms p50 hit")
box(s, Inches(0.6), Inches(4.3), Inches(5.8), Inches(2.0), "Semantic cache", "Redis Stack vector search, cosine ≥ 0.94 · local embedder, no extra API cost")
table(s, [
    ["Routing policy", "Picks"],
    ["passthrough", "The model the client asked for"],
    ["balanced", "By prompt complexity"],
    ["cost-optimized", "Cheapest capable model"],
    ["high-accuracy", "Frontier models"],
], top=2.0, widths=[2.6, 3.4], size=14)
s.shapes[-1].left = Inches(6.9)
s.shapes[-1].width = Inches(6.0)

# 7. Governance
s = slide("Governance with virtual keys", "ag-live-… / ag-test-… keys, stored only as SHA-256 hashes")
bullets(s, [
    "Per key: tenant, allowed models, RPM / TPM limits, monthly USD budget, forced PII mode, routing policy, expiry",
    "Budgets reserve worst-case cost before the provider call, then settle to the actual cost",
    "Revocation takes effect immediately; admin API and dashboard manage keys",
    "Public sandbox: server-held key, 10 requests/hour per IP, 300-token cap, cheap models only",
])

# 8. Resilience
s = slide("Resilience: when things fail")
table(s, [
    ["Failure", "Behaviour"],
    ["Provider 429 / 5xx / timeout", "Fail over to the next model; circuit breaker opens after repeated failures"],
    ["Redis down, normal key", "Fail open: skip limits and cache, keep serving; /readyz says degraded (200)"],
    ["Redis down, key with a budget", "Fail closed: 503 budget_unavailable (spend can't be counted)"],
    ["Redis down, public sandbox", "Fail closed: 503 (per-IP quota can't be enforced)"],
    ["Redis down, telemetry", "Written straight to Postgres; no logs lost"],
    ["Presidio down", "Regex-only redaction (or 503 if PII_NER_FAIL_CLOSED=true)"],
], widths=[3.8, 8.5], size=14)

# 9. Telemetry & dashboard
s = slide("Telemetry and dashboard")
bullets(s, [
    "Gateway publishes one event per request to a Redis Stream (XADD); worker batches into Postgres",
    "Worker throughput: ~11k events/s with one worker, ~29k with four",
    "Crashed-worker entries are reclaimed; invalid rows are dropped without blocking the batch",
    "Dashboard: overview charts (requests, latency, cost, savings, PII), keys, logs, providers, playground",
    "Prometheus metrics at /metrics (optional METRICS_TOKEN)",
])

# 10. Quality
s = slide("Quality and performance")
table(s, [
    ["Measure", "Result"],
    ["Tests", "116 unit + integration tests against real Postgres and Redis"],
    ["Coverage", "~84% lines, 68% branches, 85% functions; CI fails below the floor"],
    ["Gateway latency, cache miss + PII", "p50 4.6 ms · p95 10.6 ms (gateway share p50 1.4 ms)"],
    ["Exact cache hit", "p50 1.2 ms · p95 2.0 ms"],
    ["CI", "format · lint · typecheck · migrate · tests with coverage · build · Docker · Terraform"],
], widths=[4.2, 8.1], size=14)

# 11. Deploy
s = slide("Deployment options")
bullets(s, [
    "Local: docker compose up (add SEED_DEMO_DATA=true for demo traffic)",
    "Terraform for AWS (ECS Fargate) and GCP (Cloud Run)",
    "Managed: gateway on Cloud Run / App Runner, dashboard on Vercel, Upstash Redis, Neon or Supabase Postgres (DEPLOY.md)",
    "Upstash has no vector search: the semantic cache switches itself off there",
    "DEPLOY.md validated against local look-alikes only (scripts/managed-sim)",
    "Launch plan, accounts and secret placement: docs/GO_LIVE.md",
])

# 12. Status
s = slide("Status and next steps")
bullets(s, [
    "Not yet tested with real OpenAI / Anthropic / Gemini keys",
    "DEPLOY.md not yet run on real Upstash, Neon or Supabase",
    "Crashed requests can leave a budget reservation counted until the month resets",
    "Details: docs/MAINTAINER_NOTES.md · docs/PROJECT_GUIDE.md · README.md · DEPLOY.md",
])

prs.save(OUT)
print(f"wrote {OUT}")
