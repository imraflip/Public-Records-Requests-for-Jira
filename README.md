# Public Records Requests for Jira

**Public Records Requests for Jira** is a zero-egress ("Runs on Atlassian") compliance workbench built for Jira Cloud, optional Confluence Cloud, and Atlassian Rovo. It helps municipal clerks, public-agency FOIA/Sunshine officers, and legal compliance teams intake, review, redact, verify, and release responsive public records with verifiable statutory governance.

## Capabilities

- **Zero-Egress Runs on Atlassian Architecture**: Runs entirely inside Atlassian Cloud on Forge Node.js 24.x (`arm64`) functions, `@forge/kvs` (with Secret Store HMAC keys), and `.asUser()` Atlassian REST APIs. Declares zero `permissions.external` entries, zero external fonts, zero external CDNs, and zero external avatar image URLs.
- **Civic Ledger Custom UI & Compact Issue Panel**:
  - **Project Page Workbench (`jira:projectPage`)**: Synchronized side-by-side **Original Source** vs. **Live Black-Bar Redacted Preview** (`>= 1080px`) and anchor-preserving segmented tabs (`< 1080px`), styled with official Atlassian Design System tokens (`@atlaskit/tokens`, `@atlaskit/icon/core/*`) and automatic Jira Light/Dark theme synchronization (`view.theme.enable()`).
  - **Compact Issue Panel (`jira:issuePanel`)**: Single-column compliance card showing statutory clock status, readiness counters, Closure Gate Simulator, Receipt Verifier, editor-only Transition Helper, and one-click tracking opt-in for non-PRR issues — without exposing record text to browse-only viewers.
- **Three-Layer Redaction & Compliance Intelligence**:
  1. **Deterministic PII Pre-Screen Radar (Zero AI)**: Local pattern scanner flagging SSNs, Luhn-validated payment cards, email addresses, phone numbers, street addresses, and commercial/financial account numbers with exact paragraph offsets, one-click convert/dismiss controls, and automatic span reconciliation on uphold and undo.
  2. **Rovo `Public Records Officer` Agent**: Custom `rovo:agent` backed by a structured FOIA redaction playbook loaded via prompt-as-resource (`prompts/foia-redaction-review.md`) and five read/propose-only `action` modules routed through one shared Forge function (`rovo-action-router`). Non-verbatim quotes or quote-leaking rationales are rejected with self-correcting payloads; every proposal remains strictly `PENDING` until an authenticated human officer decides. UI launches are guarded by `await rovo.isEnabled()`.
  3. **Cross-Case Precedent Memory & Conflict Detector**: Indexes HMAC-fingerprinted disclosures and upheld exemptions upon release to flag **Public-Domain Waiver Warnings** (redacting text previously released unredacted) and **Exemption Consistency Conflicts** (leaving text unredacted where an exemption was previously upheld), requiring alignment or documented officer acknowledgment.
- **Real Atlassian Content Ingestion**: Imports responsive records from live Confluence pages (REST API v2), Jira custodian issue & comment threads (ADF converted to plain text), or structured paste into immutable numbered paragraphs (`P-01`, `P-02`, ...) with a hard 100 KB per-record cap.
- **Statutory Clock Engine & Case Lifecycle**: Deterministic UTC date-only business-day arithmetic skipping weekends and US Federal/custom holidays, supporting immutable Clarification Hold pause/resume intervals, formal Statutory Extensions, signed No Responsive Records determinations, and typed-confirmation **Untrack Case** removal for unsealed non-demo cases (removing local compliance storage while keeping the Jira issue intact).
- **Hard Closure Gate (`jira:workflowValidator`)**: Enforces all six compliance gates (records/determination, PII Radar resolved, proposals decided, conflicts acknowledged, no active hold, and valid sealed SHA-256 receipt) before closing tracked PRR issues, while immediately passing untracked non-PRR issues through untouched. Includes an in-app **Live Closure Gate Simulator** and **Jira Transition Helper**.
- **Dual Tamper-Evident Release Deliverables & Receipt Verifier**:
  1. **Confluence Release Package & Vaughn-Style Exemption Log** published via Confluence REST API v2, with automatic fallback to a structured Jira ADF comment on Jira-only sites.
  2. **Print-Ready Self-Contained HTML External Requester Release Packet** (`PRR-{issueKey}-Release-Packet.html`) with forced-print black bars (`print-color-adjust: exact`), zero unredacted source leakage, Appendix A (Vaughn Index), and Appendix B (SHA-256 Release Certification & keyed `quoteHash` verification guide).
  3. **Live Receipt Verifier**: Recomputes the canonical SHA-256 digest from stored KVS state on demand to detect tampering.
- **Fresh-Site Ergonomics**: Dynamic Jira `createmeta` issue-type lookup with project fallback (zero hardcoded issue-type names or IDs), Confluence-disconnected fallback, and an idempotent 3-scenario **Seed Realistic Demo** / **Reset Demo** workflow. *(Note: the demo index is installation-wide so re-seeding stays idempotent across projects; the Reset Demo confirmation dialog lists every indexed demo issue key prior to deletion.)*

## Required Permissions (7 Least-Privilege Scopes)

`manifest.yml` declares zero `permissions.external` entries and strictly seven Atlassian scopes:

| Scope | Purpose |
| --- | --- |
| `storage:app` | Persist PRR cases, normalized records, findings, redactions, conflicts, precedents, sealed receipts, and installation HMAC secret in `@forge/kvs` |
| `read:jira-work` | Query `createmeta`, permissions, issue threads/comments, and workflow transitions as the signed-in user |
| `write:jira-work` | Create PRR/demo issues, execute workflow transitions, post Jira-comment release fallbacks, and clean up demo issues |
| `read:jira-user` | Read the signed-in user's time zone/display name and resolve officer display names (never storing avatars or emails) |
| `read:page:confluence` | Search and import live Confluence pages when Confluence is installed (`app.compatibility.confluence.required: false`) |
| `write:page:confluence` | Publish Confluence Release Package pages upon release finalization |
| `read:space:confluence` | List accessible Confluence spaces for ingestion and release publishing pickers |

## Configuring the Hard Closure Gate Validator

The `prr-closure-gate-validator` (`Public Records Closure Gate`) module supports both **company-managed** and **team-managed** Jira projects:

- **Company-managed projects**: Go to **Project settings → Workflows**, edit the workflow, select the transition into your **Done** status category, open **Validators → Add validator**, and select **Public Records Closure Gate**.
- **Team-managed projects**: Go to **Project settings → Issue types → Edit workflow**, select the transition into your **Done** status, open **Rules → Add rule → Validate details**, and add **Public Records Closure Gate**.

Attach the validator only to transitions into the Done category. Non-PRR Jira issues pass through immediately (`{ result: true }`).

## Prerequisites

- Node.js `>= 22.0.0` (verified on `v24.23.0`)
- npm `>= 10` (verified on `11.21.3`)
- Atlassian Forge CLI (`@forge/cli` `16.1.0+`) authenticated via `forge login`

## Local Development & Verification

Install root and workbench UI dependencies:

```bash
npm install
npm --prefix static/workbench install
```

Run TypeScript typechecking across backend and Custom UI:

```bash
npm run typecheck
```

Build the Custom UI workbench (`static/workbench/dist`):

```bash
npm run build:ui
```

Run unit and integration tests (Vitest):

```bash
npm test
```

Run end-to-end browser tests (Playwright Chromium):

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
