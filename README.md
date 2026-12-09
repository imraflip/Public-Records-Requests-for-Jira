# Public Records Requests for Jira

**Public Records Requests for Jira** is a zero-egress ("Runs on Atlassian") compliance workbench built for Jira Cloud, optional Confluence Cloud, and Atlassian Rovo. It is designed to help municipal clerks, public-agency FOIA/Sunshine officers, and legal compliance teams intake, review, redact, and release responsive public records with verifiable statutory governance.

## Target Capabilities

- **Zero-Egress Runs on Atlassian Architecture**: Operates entirely within Atlassian Cloud using Forge Node.js 24.x functions, `@forge/kvs`, and Atlassian product APIs with zero external network egress, external fonts, or third-party CDNs.
- **Three-Layer Redaction & Compliance Intelligence**:
  1. **Deterministic PII Pre-Screen Radar**: Local, non-AI pattern scanner flagging SSNs, email addresses, phone numbers, street addresses, and account numbers with exact paragraph offsets.
  2. **Rovo Public Records Officer**: A custom `rovo:agent` backed by a structured FOIA redaction playbook and five read/propose-only actions routed through a single Forge function. Every AI redaction proposal is verified verbatim against normalized source paragraphs and remains strictly `PENDING` until an authenticated human officer decides.
  3. **Cross-Case Precedent Memory & Conflict Detector**: Tracks prior disclosures and upheld exemptions across cases to raise **Public-Domain Waiver Warnings** (redacting text previously released unredacted) and **Consistency Conflict Warnings** (releasing text where an exemption was previously upheld).
- **Real Atlassian Content Ingestion**: Imports responsive records from live Confluence pages, Jira custodian issue and comment threads, or structured paste into immutable numbered paragraphs (`P-01`, `P-02`, ...) with a 100 KB per-record cap.
- **Statutory Clock Engine**: Deterministic business-day calculation skipping weekends and holidays, supporting immutable Clarification Hold pause/resume intervals and formal Statutory Extensions.
- **Hard Closure Lock**: A `jira:workflowValidator` supporting both company-managed and team-managed Jira projects prevents closing tracked public-records issues until all compliance gates pass and a canonical SHA-256 release receipt is sealed (while passing all non-PRR Jira issues through untouched). Includes an in-app Live Closure Gate Simulator and Jira transition helper.
- **Dual Tamper-Evident Release Deliverables**:
  1. **Confluence Release Package & Vaughn-Style Exemption Log** published via Confluence REST API v2, with automatic fallback to a structured Jira issue comment on Jira-only sites.
  2. **Print-Ready Self-Contained HTML External Requester Release Packet** with forced-print black-bar redactions, zero unredacted source leakage, and a verifiable canonical SHA-256 receipt.
- **Fresh-Site Demo Ergonomics**: Dynamic Jira `createmeta` issue-type lookup (no hardcoded issue types), guarded Rovo sidebar launching (`rovo.isEnabled()`), and an idempotent Realistic Demo Seeder with Clean Reset.

## Prerequisites

- Node.js `>= 22.0.0` (verified on `v24.23.0`)
- npm `>= 10`
- Atlassian Forge CLI (`@forge/cli` `16.1.0+`) authenticated via `forge login`

## Local Development & Verification

Install root and workbench UI dependencies:

```bash
npm install
npm --prefix static/workbench install
```

Build the Custom UI workbench (`static/workbench/dist`):

```bash
npm run build:ui
```

Run TypeScript typechecking across backend and UI:

```bash
npm run typecheck
```

Run unit and integration tests (Vitest):

```bash
npm test
```

Run end-to-end browser tests (Playwright):

```bash
npm run test:e2e
```

Validate the Forge manifest and function handlers:

```bash
npm run lint:forge
```

## Deployment & Installation

Deploy to your Forge development environment:

```bash
forge deploy --non-interactive -e development
```

Install onto a Jira Cloud site (Confluence is optional; the app degrades cleanly on Jira-only sites):

```bash
forge install --non-interactive --site <your-site>.atlassian.net --product jira -e development
```

When scopes or permissions change, upgrade the existing installation:

```bash
forge install --non-interactive --upgrade --site <your-site>.atlassian.net --product jira -e development
```

## License

MIT
