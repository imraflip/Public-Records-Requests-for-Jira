import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const ALLOWED_URL_PREFIXES = ['http://127.0.0.1:4173', 'data:', 'blob:', 'about:'];

function attachZeroEgressMonitors(page: Page): {
  pageErrors: string[];
  consoleErrors: string[];
  externalRequests: string[];
} {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const externalRequests: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('request', (req) => {
    const url = req.url();
    if (!ALLOWED_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) {
      externalRequests.push(`${req.method()} ${url}`);
    }
  });

  return { pageErrors, consoleErrors, externalRequests };
}

test.describe('Civic Ledger Workbench E2E (Wide Desktop & Core Workflows)', () => {
  test('renders wide >=1080px split-pane with distinct 3-layer intelligence semantics', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');

    const originalPane = page.getByTestId('original-source-pane');
    const redactedPane = page.getByTestId('redacted-preview-pane');
    await expect(originalPane).toBeVisible();
    await expect(redactedPane).toBeVisible();

    const origBox = await originalPane.boundingBox();
    const redBox = await redactedPane.boundingBox();
    expect(origBox).not.toBeNull();
    expect(redBox).not.toBeNull();
    expect(origBox!.x).toBeLessThan(redBox!.x);
    expect(Math.abs(origBox!.width - redBox!.width)).toBeLessThan(40);

    // Distinct 3-layer intelligence markers + manual names hint
    await expect(page.getByTestId('pii-manual-names-hint')).toBeVisible();
    await expect(originalPane.locator('.prr-hl-pii').first()).toBeVisible();
    await expect(originalPane.locator('.prr-inline-chip-pii').first()).toContainText('[PII ·');
    await expect(originalPane.locator('.prr-hl-rovo').first()).toBeVisible();
    await expect(originalPane.locator('.prr-inline-chip-rovo').first()).toContainText('[Sample proposal (seeded) ·');
    await expect(originalPane.getByTestId('conflict-banner').first()).toBeVisible();

    // Distinct CSS border styles between PII (dotted) and Rovo (dashed)
    const styles = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { querySelector: (s: string) => unknown };
        getComputedStyle: (el: unknown) => { borderBottomStyle: string; borderTopStyle: string };
      };
      const pii = g.document.querySelector('.prr-hl-pii');
      const rovo = g.document.querySelector('.prr-hl-rovo');
      return {
        piiBorderBottom: pii ? g.getComputedStyle(pii).borderBottomStyle : '',
        rovoBorderStyle: rovo ? g.getComputedStyle(rovo).borderTopStyle : ''
      };
    });
    expect(styles.piiBorderBottom).toBe('dotted');
    expect(styles.rovoBorderStyle).toBe('dashed');

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('projects tactile black bars with zero DOM leakage in redacted pane, provenance card, Vaughn log, and Dark Mode', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');

    const originalPane = page.getByTestId('original-source-pane');
    const redactedPane = page.getByTestId('redacted-preview-pane');

    // Convert SSN PII hit (412-55-8192) on P-03
    const p2 = originalPane.locator('[data-paragraph-id="P-03"]');
    await p2.getByRole('button', { name: /Convert \(b\(6\)\)/i }).first().click();
    await p2.getByRole('button', { name: /Confirm & Uphold Redaction/i }).click();

    // Uphold sample b(4) proposal on P-08
    const p7 = originalPane.locator('[data-paragraph-id="P-08"]');
    await p7.getByRole('button', { name: /^Uphold$/i }).click();

    // Verify black bars rendered in live redacted preview
    const blackBars = redactedPane.getByTestId('black-bar');
    await expect(blackBars.first()).toBeVisible();
    expect(await blackBars.count()).toBeGreaterThanOrEqual(2);

    // Click first black bar to inspect quote-free provenance card
    await blackBars.first().click();
    const provenance = page.getByTestId('provenance-card');
    await expect(provenance).toBeVisible();

    // Assert zero unredacted upheld quotes in redacted pane, provenance card, and Vaughn Exemption Log
    const redactedHtml = await redactedPane.innerHTML();
    const redactedText = await redactedPane.textContent();
    const provHtml = await provenance.innerHTML();
    const vaughnSection = page.locator('.prr-compliance-section');
    const vaughnHtml = await vaughnSection.innerHTML();

    for (const secret of ['412-55-8192', 'unit price of $142,500 per span']) {
      expect(redactedHtml).not.toContain(secret);
      expect(redactedText ?? '').not.toContain(secret);
      expect(provHtml).not.toContain(secret);
      expect(vaughnHtml).not.toContain(secret);
    }

    // Verify Upheld layer marker in Original Source Pane is solid-bordered and distinct
    await expect(originalPane.locator('.prr-hl-upheld').first()).toBeVisible();
    await expect(originalPane.locator('.prr-inline-chip-upheld').first()).toContainText('[UPHELD ·');

    // Toggle Dark Mode and verify high-contrast black-bar rendering
    await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { documentElement: { setAttribute: (k: string, v: string) => void } };
      };
      g.document.documentElement.setAttribute('data-color-mode', 'dark');
    });
    const darkBarStyle = await blackBars.first().evaluate((el) => {
      const g = globalThis as unknown as {
        getComputedStyle: (node: unknown) => { backgroundColor: string; color: string };
      };
      const cs = g.getComputedStyle(el);
      return { bg: cs.backgroundColor, fg: cs.color };
    });
    expect(darkBarStyle.bg).toBe('rgb(0, 0, 0)');
    expect(darkBarStyle.fg).toBe('rgb(255, 255, 255)');

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('shows manual redaction disabled hints, closes form on success, and reopens PII on undo', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');

    const originalPane = page.getByTestId('original-source-pane');
    const redactedPane = page.getByTestId('redacted-preview-pane');
    const p1 = originalPane.locator('[data-paragraph-id="P-01"]');

    await p1.getByRole('button', { name: /Redact Quote/i }).click();
    const form = p1.getByTestId('manual-redaction-form');
    await expect(form).toBeVisible();

    const submitBtn = form.getByRole('button', { name: /Uphold Manual Redaction/i });
    const hint = form.getByTestId('manual-redaction-disabled-hint');

    // 1) Empty quote hint
    await expect(submitBtn).toBeDisabled();
    await expect(hint).toContainText('Enter or select an exact quote');

    // 2) Short rationale hint
    await form.locator('input[type="text"]').fill('Elm Creek bridge');
    await form.locator('textarea').fill('Short');
    await expect(submitBtn).toBeDisabled();
    await expect(hint).toContainText('Add at least 7 more characters');

    // 3) Quote leak warning hint
    await form.locator('textarea').fill('This rationale leaks Elm Creek bridge directly.');
    await expect(submitBtn).toBeDisabled();
    await expect(hint).toContainText('Remove the redacted text or its digits');

    // 4) Valid rationale clears hint, enables button, and closes form reliably on success
    await form.locator('textarea').fill('Protected infrastructure assessment details withheld under statutory exemption.');
    await expect(hint).toHaveCount(0);
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    await expect(form).toHaveCount(0);
    await expect(redactedPane.locator('[data-paragraph-id="P-01"]').getByTestId('black-bar')).toBeVisible();
    expect(await redactedPane.innerHTML()).not.toContain('Elm Creek bridge');

    // 5) Convert SSN hit on P-03, then Undo / Reject and confirm PII hit reopens with count announcement
    const piiPill = page.getByRole('button', { name: /PII Radar Hits/i });
    await expect(piiPill).toContainText('(5)');

    const p2 = originalPane.locator('[data-paragraph-id="P-03"]');
    await p2.getByRole('button', { name: /Convert \(b\(6\)\)/i }).first().click();
    await p2.getByRole('button', { name: /Confirm & Uphold Redaction/i }).click();
    await expect(piiPill).toContainText('(4)');

    await p2.getByRole('button', { name: /Undo \/ Reject/i }).first().click();
    await expect(piiPill).toContainText('(5)');
    await expect(page.locator('[aria-live="polite"]')).toContainText('Redaction rejected; 1 PII hit reopened.');

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('handles Consistency Conflict, Waiver Warning acknowledgment, and synchronized Jump without snap-back', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');

    const originalPane = page.getByTestId('original-source-pane');
    await expect(originalPane).toBeVisible({ timeout: 15_000 });

    // 1) Consistency Conflict on P-07 -> Apply Precedent Exemption -> Uphold resolves conflict
    const p6 = originalPane.locator('[data-paragraph-id="P-07"]');
    await expect(p6.getByTestId('conflict-banner')).toContainText('Exemption Consistency Conflict', {
      timeout: 15_000
    });
    await p6.getByRole('button', { name: /Apply Precedent Exemption/i }).click();
    await p6.getByRole('button', { name: /Uphold Manual Redaction/i }).click();
    await expect(p6.getByTestId('conflict-banner')).toHaveCount(0);

    // 2) Redact previously released sentence on P-06 -> triggers WAIVER_WARNING -> acknowledge with note >= 10 chars
    const p5 = originalPane.locator('[data-paragraph-id="P-06"]');
    await p5.getByRole('button', { name: /Redact Quote/i }).click();
    const form = p5.getByTestId('manual-redaction-form');
    await form.locator('input[type="text"]').fill('The steel girder replacement schedule was approved by the Public Works Committee.');
    await form.locator('textarea').fill('Evaluating statutory exemption applicability despite prior administrative mention.');
    await form.getByRole('button', { name: /Uphold Manual Redaction/i }).click();

    await expect(p5.getByTestId('conflict-banner')).toContainText('Public-Domain Waiver Warning');
    await p5.getByRole('button', { name: /Acknowledge Waiver Risk/i }).click();
    await p5.locator('textarea').fill('Legal counsel reviewed prior disclosure scope and documented waiver risk.');
    await p5.getByRole('button', { name: /Record Acknowledgment/i }).click();
    await expect(p5.getByTestId('conflict-banner')).toContainText('Acknowledged');

    // 3) Precedent Conflicts tab Jump to P-06 -> scroll works and does not snap back on later filter changes
    await page.getByTestId('tab-precedent-conflicts').click();
    const jumpBtn = page.locator('.prr-compliance-section').getByRole('button', { name: /Jump to P-06/i }).first();
    await expect(jumpBtn).toBeVisible();
    await jumpBtn.click();
    await expect(originalPane.locator('[data-paragraph-id="P-06"]')).toHaveAttribute('data-focused', 'true');

    // Scroll manually to top and toggle filter; ensure scroll does not snap back to P-06
    await page.getByRole('button', { name: /PII Radar Hits/i }).click();
    await expect(originalPane.locator('[data-paragraph-id="P-03"]')).toHaveAttribute('data-focused', 'true');

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('runs Closure Gate Simulator, Transition Helper block, Finalize Release, real HTML download, hidden srcdoc print, and Receipt Verifier', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);

    // Observe injected hidden srcdoc print iframe without blocking headless print
    await page.addInitScript(() => {
      const g = globalThis as unknown as {
        __capturedPrintSrcdocs?: string[];
        Node: { prototype: { appendChild: (child: unknown) => unknown } };
      };
      g.__capturedPrintSrcdocs = [];
      const origAppend = g.Node.prototype.appendChild;
      g.Node.prototype.appendChild = function (this: unknown, child: unknown): unknown {
        const maybeFrame = child as { tagName?: string; title?: string; srcdoc?: string } | null;
        if (
          maybeFrame &&
          maybeFrame.tagName === 'IFRAME' &&
          maybeFrame.title === 'Release packet print frame' &&
          typeof maybeFrame.srcdoc === 'string'
        ) {
          g.__capturedPrintSrcdocs!.push(maybeFrame.srcdoc);
        }
        return origAppend.call(this, child);
      };
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');

    // 1) Closure Gate Simulator & Jira Transition Helper on blocked case PRR-2
    await page.getByRole('tab', { name: /Closure Gate/i }).click();
    await page.getByTestId('run-gate-simulation-btn').click();
    await expect(page.locator('[aria-live="polite"]')).toContainText('Closure gate simulation: blocked.');

    await page.getByTestId('load-transitions-btn').click();
    await page.locator('#prr-gate-transition-select').selectOption('31');
    await page.getByTestId('run-transition-btn').click();
    await expect(page.getByTestId('transition-rejected')).toContainText('PRR Closure Gate Blocked:');

    // 2) Switch to sealed case PRR-1 and verify simulator passes 6/6
    await page.getByLabel('Select Public Records Case').selectOption('PRR-1');
    await page.getByTestId('run-gate-simulation-btn').click();
    await expect(page.locator('[aria-live="polite"]')).toContainText('all 6 gates pass');

    // 3) Switch to PRR-3, resolve all items (resume hold, convert phone PII, uphold Rovo proposal), finalize & seal
    await page.getByLabel('Select Public Records Case').selectOption('PRR-3');
    await page.getByRole('tab', { name: /Statutory Clock & Holds/i }).click();
    await page.getByRole('button', { name: /Resume Statutory Clock/i }).click();

    const originalPane = page.getByTestId('original-source-pane');
    const p2 = originalPane.locator('[data-paragraph-id="P-02"]');
    await p2.getByRole('button', { name: /Convert \(b\(6\)\)/i }).click();
    await p2.getByRole('button', { name: /Confirm & Uphold Redaction/i }).click();

    const p3 = originalPane.locator('[data-paragraph-id="P-03"]');
    await p3.getByRole('button', { name: /^Uphold$/i }).click();

    // The sample email record carries its own phone and email hits.
    await page.getByRole('tab', { name: /Record 2: Email thread/ }).click();
    for (const id of ['P-03', 'P-08']) {
      const paragraph = originalPane.locator(`[data-paragraph-id="${id}"]`);
      await paragraph.getByRole('button', { name: /Convert \(b\(6\)\)/i }).click();
      await paragraph.getByRole('button', { name: /Confirm & Uphold Redaction/i }).click();
      await expect(paragraph.getByRole('button', { name: /Convert \(b\(6\)\)/i })).toHaveCount(0);
    }

    await page.getByRole('button', { name: /Mark Ready for Release/i }).click();
    await page.getByTestId('finalize-release-btn').click();

    const finalizeModal = page.getByTestId('finalize-release-modal');
    await expect(finalizeModal).toBeVisible();
    await finalizeModal.getByTestId('confirm-finalize-btn').click();
    await expect(finalizeModal.getByTestId('finalize-result')).toBeVisible();
    await finalizeModal.getByRole('button', { name: /^Done$/i }).click();

    // 4) Open Release & Tamper-Evident Receipt tab, verify receipt integrity
    await page.getByTestId('tab-release').click();
    const shaDigest = (await page.getByTestId('receipt-sha256').textContent())?.trim() ?? '';
    expect(shaDigest).toMatch(/^[0-9a-f]{64}$/);

    await page.getByTestId('verify-receipt-btn').click();
    await expect(page.getByTestId('verify-result')).toHaveAttribute('data-valid', 'true');
    await expect(page.getByTestId('verify-result')).toContainText('VALID');

    // 5) Intercept real HTML Release Packet download and assert non-leakage + print CSS + zero external assets
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('download-packet-btn').click()
    ]);
    expect(download.suggestedFilename()).toBe('PRR-PRR-3-Release-Packet.html');
    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    const packetHtml = readFileSync(downloadPath!, 'utf8');

    expect(packetHtml).toContain('print-color-adjust: exact');
    expect(packetHtml).toContain('Appendix B');
    expect(packetHtml).toContain(shaDigest);
    expect(packetHtml).not.toMatch(/https?:\/\//i);
    // Zero unredacted upheld quotes in emitted packet
    expect(packetHtml).not.toContain('(555) 381-2297');
    expect(packetHtml).not.toContain("Supervisor's draft finding: operator fatigue likely contributed");

    // 6) Click Print Packet and verify hidden srcdoc iframe drops inline onclick="window.print()"
    await page.getByTestId('print-packet-btn').click();
    await expect(page.locator('[aria-live="polite"]')).toContainText('Opened the print dialog');
    const capturedSrcdocs = await page.evaluate(
      () => (globalThis as unknown as { __capturedPrintSrcdocs?: string[] }).__capturedPrintSrcdocs ?? []
    );
    expect(capturedSrcdocs.length).toBeGreaterThanOrEqual(1);
    const printDoc = capturedSrcdocs[0]!;
    expect(printDoc).toContain('print-color-adjust: exact');
    expect(printDoc).not.toContain('onclick="window.print()"');
    expect(printDoc).not.toContain('(555) 381-2297');

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('supports Untrack Case (non-demo unsealed only), Seed/Reset Demo modal, Confluence fallback, and KVS_REVISION_CONFLICT', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');

    // Untrack button must NOT appear on demo case PRR-2 or sealed case PRR-1
    await expect(page.getByTestId('untrack-case-btn')).toHaveCount(0);
    await page.getByLabel('Select Public Records Case').selectOption('PRR-1');
    await expect(page.getByTestId('untrack-case-btn')).toHaveCount(0);

    // Create a new non-demo case and verify Untrack Case modal flow
    await page.getByRole('button', { name: /New PRR Case/i }).click();
    await page.locator('#prr-case-title').fill('Stormwater Drainage Maintenance Logs');
    await page.getByRole('button', { name: /Create PRR Case/i }).click();

    await expect(page.getByTestId('untrack-case-btn')).toBeVisible();
    await page.getByTestId('untrack-case-btn').click();

    const untrackModal = page.getByTestId('untrack-case-modal');
    await expect(untrackModal).toBeVisible();
    await expect(untrackModal.getByTestId('cancel-untrack-case-btn')).toBeFocused();
    await expect(untrackModal.getByTestId('confirm-untrack-case-btn')).toBeDisabled();

    await untrackModal.getByTestId('untrack-confirm-input').fill('PRR-999');
    await expect(untrackModal.getByTestId('confirm-untrack-case-btn')).toBeDisabled();

    await untrackModal.getByTestId('untrack-confirm-input').fill('PRR-4');
    await expect(untrackModal.getByTestId('confirm-untrack-case-btn')).toBeEnabled();
    await untrackModal.getByTestId('confirm-untrack-case-btn').click();

    await expect(untrackModal).toHaveCount(0);
    await expect(page.locator('[aria-live="polite"]')).toContainText('Untracked PRR-4');
    await expect(page.getByLabel('Select Public Records Case')).not.toContainText('PRR-4');

    // Empty workspace -> Seed Realistic Demo -> Reset Demo modal lists demo keys with Cancel focused -> confirm
    await page.goto('/?empty=true');
    await expect(page.getByTestId('empty-workspace-onboarding')).toBeVisible();
    await page.getByRole('button', { name: /Seed Realistic Demo \(3 Scenarios\)/i }).click();
    await expect(page.getByTestId('original-source-pane')).toBeVisible();

    await page.getByRole('button', { name: /^Reset Demo$/i }).click();
    const resetModal = page.getByTestId('reset-demo-modal');
    await expect(resetModal).toBeVisible();
    await expect(resetModal).toContainText('PRR-1');
    await expect(resetModal).toContainText('PRR-2');
    await expect(resetModal).toContainText('PRR-3');
    await expect(resetModal.getByTestId('cancel-reset-demo-btn')).toBeFocused();
    await resetModal.getByTestId('confirm-reset-demo-btn').click();
    await expect(page.getByTestId('empty-workspace-onboarding')).toBeVisible();

    // Confluence unavailable fallback disables Confluence ingestion tab cleanly
    await page.goto('/?confluence=false');
    await page.getByRole('button', { name: /Ingest Record/i }).click();
    const confTab = page.getByRole('tab', { name: /Confluence Page/i });
    await expect(confTab).toBeDisabled();
    await page.keyboard.press('Escape');

    // KVS_REVISION_CONFLICT displays verbatim reload banner
    await page.goto('/?simulateConflict=true');
    const p7 = page.getByTestId('original-source-pane').locator('[data-paragraph-id="P-08"]');
    await p7.getByRole('button', { name: /^Uphold$/i }).click();
    await expect(page.locator('[aria-live="polite"]')).toContainText(
      'This case changed since you loaded it. Reload the case and try again.'
    );

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('built Custom UI bundle has zero egress assets and every JS chunk is strictly under 500 kB', () => {
    const distDir = resolve(__dirname, '../../static/workbench/dist');
    const indexHtml = readFileSync(join(distDir, 'index.html'), 'utf8');

    // Relative ./assets/ references only; zero external <script src> or <link href>
    expect(indexHtml).toContain('./assets/');
    expect(indexHtml).not.toMatch(/<(?:script|link|img)[^>]+(?:src|href)=["'](?:https?:)?\/\//i);

    const assetsDir = join(distDir, 'assets');
    const files = readdirSync(assetsDir);
    const jsFiles = files.filter((f) => f.endsWith('.js'));
    const cssFiles = files.filter((f) => f.endsWith('.css'));
    expect(jsFiles.length).toBeGreaterThanOrEqual(3);
    expect(cssFiles.length).toBeGreaterThanOrEqual(1);

    for (const cssFile of cssFiles) {
      const css = readFileSync(join(assetsDir, cssFile), 'utf8');
      expect(css).not.toMatch(/@font-face/i);
      expect(css).not.toMatch(/url\(\s*["']?(?:https?:)?\/\//i);
      expect(css).not.toMatch(/@import\s+(?:url\()?["']?(?:https?:)?\/\//i);
    }

    for (const jsFile of jsFiles) {
      const fullPath = join(assetsDir, jsFile);
      const sizeBytes = statSync(fullPath).size;
      expect(sizeBytes, `${jsFile} (${sizeBytes} bytes) must stay below 500 kB`).toBeLessThan(500 * 1024);

      const js = readFileSync(fullPath, 'utf8');
      // Zero runtime fetch/XHR to external origins
      expect(js).not.toMatch(/\bfetch\(\s*["'`]https?:\/\//i);
      expect(js).not.toMatch(/\.open\(\s*["'`][A-Z]+["'`]\s*,\s*["'`]https?:\/\//i);
    }
  });
});
