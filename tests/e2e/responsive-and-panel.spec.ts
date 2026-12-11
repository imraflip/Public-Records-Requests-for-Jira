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

test.describe('Responsive Layout, Issue Panel, Viewer Isolation, Iframe Guard & Accessibility', () => {
  test('guards Rovo triggers via rovo.isEnabled() in Workbench and Compact Issue Panel', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });

    // Default: Rovo enabled
    await page.goto('/');
    await expect(page.getByTestId('ask-rovo-btn')).toBeVisible();

    await page.goto('/?view=issuePanel&issueKey=PRR-2');
    await expect(page.getByTestId('issue-panel-rovo-btn')).toBeVisible();

    // ?rovo=false hides both buttons completely
    await page.goto('/?rovo=false');
    await expect(page.getByTestId('original-source-pane')).toBeVisible();
    await expect(page.getByTestId('ask-rovo-btn')).toHaveCount(0);

    await page.goto('/?view=issuePanel&issueKey=PRR-2&rovo=false');
    await expect(page.getByTestId('issue-panel-card')).toBeVisible();
    await expect(page.getByTestId('issue-panel-rovo-btn')).toHaveCount(0);

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('switches cleanly to narrow (<1080px) segmented tabs preserving P-XX focus with zero horizontal overflow', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 800, height: 900 });
    await page.goto('/');

    const tabs = page.getByTestId('segmented-tabs');
    await expect(tabs).toBeVisible();
    await expect(page.getByTestId('original-source-pane')).toBeVisible();
    await expect(page.getByTestId('redacted-preview-pane')).toBeHidden();

    // Focus P-03 in Original Source
    await page.getByTestId('original-source-pane').getByRole('button', { name: 'P-03' }).click();
    await expect(
      page.getByTestId('original-source-pane').locator('[data-paragraph-id="P-03"]')
    ).toHaveAttribute('data-focused', 'true');

    // Switch to Live Redacted Preview -> P-03 remains focused
    await tabs.getByRole('tab', { name: /Live Redacted Preview/i }).click();
    await expect(page.getByTestId('redacted-preview-pane')).toBeVisible();
    await expect(page.getByTestId('original-source-pane')).toBeHidden();
    await expect(
      page.getByTestId('redacted-preview-pane').locator('[data-paragraph-id="P-03"]')
    ).toHaveAttribute('data-focused', 'true');

    // Switch to Vaughn Log & Gate
    await tabs.getByRole('tab', { name: /Vaughn Log & Gate/i }).click();
    await expect(page.locator('.prr-compliance-section')).toBeVisible();

    // Zero horizontal overflow
    const overflow = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { documentElement: { scrollWidth: number; clientWidth: number } };
      };
      return {
        scrollWidth: g.document.documentElement.scrollWidth,
        clientWidth: g.document.documentElement.clientWidth
      };
    });
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('renders compact jira:issuePanel for tracked, sealed, untracked opt-in, and browse-only viewer isolation', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 520, height: 760 });

    // 1) Tracked case (PRR-2): zero raw record text in DOM
    await page.goto('/?view=issuePanel&issueKey=PRR-2');
    const card = page.getByTestId('issue-panel-card');
    await expect(card).toBeVisible();
    const cardHtml = await card.innerHTML();
    for (const rawSecret of ['412-55-8192', 'j.miller@cityworks.example', '742 Evergreen Terrace']) {
      expect(cardHtml).not.toContain(rawSecret);
    }

    // 2) Sealed case (PRR-1): supports ReceiptVerifier
    await page.goto('/?view=issuePanel&issueKey=PRR-1');
    await expect(page.getByTestId('issue-panel-card')).toContainText('Sealed Receipt');
    await page.getByTestId('verify-receipt-btn').click();
    await expect(page.getByTestId('verify-result')).toContainText('VALID');

    // 3) Untracked opt-in flow
    await page.goto('/?view=issuePanel&tracked=false&issueKey=PRR-99');
    await expect(page.getByTestId('issue-panel-empty')).toBeVisible();
    await page.getByRole('button', { name: /Track this issue as a Public Records Request/i }).click();
    await page.getByRole('button', { name: /Start Tracking Case/i }).click();
    await expect(page.getByTestId('issue-panel-card')).toBeVisible();
    await expect(page.getByTestId('issue-panel-card')).toContainText('PRR-99');

    // 4) Browse-only viewer isolation in Issue Panel: hides Transition Helper, keeps Simulator & Verifier
    await page.goto('/?view=issuePanel&issueKey=PRR-1&viewer=true');
    await expect(page.getByTestId('issue-panel-card')).toBeVisible();
    await expect(page.getByTestId('load-transitions-btn')).toHaveCount(0);
    await expect(page.getByTestId('run-gate-simulation-btn')).toBeVisible();
    await page.getByTestId('verify-receipt-btn').click();
    await expect(page.getByTestId('verify-result')).toContainText('VALID');

    // 5) Browse-only viewer isolation in Workbench: Read-Only Summary Card, hides edit/finalize/packet/untrack controls
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/?viewer=true');
    await expect(page.getByTestId('readonly-case-summary')).toBeVisible();
    await expect(page.getByTestId('original-source-pane')).toHaveCount(0);
    await expect(page.getByTestId('load-transitions-btn')).toHaveCount(0);
    await expect(page.getByTestId('finalize-release-btn')).toHaveCount(0);
    await expect(page.getByTestId('download-packet-btn')).toHaveCount(0);
    await expect(page.getByTestId('print-packet-btn')).toHaveCount(0);
    await expect(page.getByTestId('untrack-case-btn')).toHaveCount(0);
    await expect(page.getByTestId('run-gate-simulation-btn')).toBeVisible();

    // Switch to sealed PRR-1 as viewer: Receipt Verifier works, packet controls remain absent
    await page.getByLabel('Select Public Records Case').selectOption('PRR-1');
    await expect(page.getByTestId('readonly-case-summary')).toBeVisible();
    await page.getByTestId('verify-receipt-btn').click();
    await expect(page.getByTestId('verify-result')).toContainText('VALID');
    await expect(page.getByTestId('download-packet-btn')).toHaveCount(0);

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('renders host-connection-error inside an iframe without Forge host bridge (zero silent demo fallback)', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.route('http://127.0.0.1:4173/__iframe_host_test__', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><iframe id="prr-frame" src="/" style="width:1200px;height:800px;border:0;"></iframe></body></html>'
      });
    });

    await page.goto('http://127.0.0.1:4173/__iframe_host_test__');
    const frame = page.frameLocator('#prr-frame');
    const errCard = frame.getByTestId('host-connection-error');
    await expect(errCard).toBeVisible();
    await expect(errCard).toContainText('Unable to connect to Jira. Reload the page.');
    await expect(frame.getByTestId('standalone-preview-badge')).toHaveCount(0);

    const frameText = (await frame.locator('body').textContent()) ?? '';
    expect(frameText).not.toContain('PRR-1');
    expect(frameText).not.toContain('PRR-2');
    expect(frameText).not.toContain('PRR-3');
    expect(frameText).not.toContain('Bridge Inspection');

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });

  test('passes keyboard navigation, ARIA semantics, and computed WCAG 2.1 AA contrast across Light & Dark themes', async ({ page }) => {
    const monitors = attachZeroEgressMonitors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');

    // Semantic landmarks and live region
    await expect(page.locator('header.prr-header')).toBeVisible();
    await expect(page.locator('main.prr-main')).toBeVisible();
    await expect(page.locator('[aria-live="polite"]')).toBeAttached();

    // Escape dismisses modals and inline drafts
    await page.getByRole('button', { name: /^Reset Demo$/i }).click();
    await expect(page.getByTestId('reset-demo-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('reset-demo-modal')).toHaveCount(0);

    const p1 = page.getByTestId('original-source-pane').locator('[data-paragraph-id="P-01"]');
    await p1.getByRole('button', { name: /Redact Quote/i }).click();
    await expect(p1.getByTestId('manual-redaction-form')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(p1.getByTestId('manual-redaction-form')).toHaveCount(0);

    // Uphold a proposal so all 4 layers (PII, Rovo, Upheld, Conflict) + black bar are present for contrast checks
    const p7 = page.getByTestId('original-source-pane').locator('[data-paragraph-id="P-07"]');
    await p7.getByRole('button', { name: /^Uphold$/i }).click();

    const blackBar = page.getByTestId('redacted-preview-pane').getByTestId('black-bar').first();
    await expect(blackBar).toBeVisible();
    const ariaLabel = (await blackBar.getAttribute('aria-label')) ?? '';
    expect(ariaLabel).toContain('Redacted under Exemption b(4)');
    expect(ariaLabel).not.toContain('$142,500');

    // Measure computed WCAG 2.1 AA contrast ratios in BOTH Light and Dark themes
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const measureThemeContrast = async (mode: 'light' | 'dark') => {
      await page.evaluate((m) => {
        const g = globalThis as unknown as {
          document: { documentElement: { setAttribute: (k: string, v: string) => void } };
        };
        g.document.documentElement.setAttribute('data-color-mode', m);
      }, mode);
      await page.evaluate(() => {
        const g = globalThis as unknown as {
          requestAnimationFrame: (cb: () => void) => number;
        };
        return new Promise<void>((r) => g.requestAnimationFrame(() => g.requestAnimationFrame(() => r())));
      });

      return page.evaluate(() => {
        interface DomEl {
          parentElement: DomEl | null;
        }
        const g = globalThis as unknown as {
          document: { querySelector: (s: string) => DomEl | null };
          getComputedStyle: (el: DomEl) => { backgroundColor: string; color: string };
        };

        function parseRgba(input: string): [number, number, number, number] {
          const m = input.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
          if (!m) return [0, 0, 0, 1];
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        }

        function compositeOver(fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] {
          const a = fg[3];
          return [
            fg[0] * a + bg[0] * (1 - a),
            fg[1] * a + bg[1] * (1 - a),
            fg[2] * a + bg[2] * (1 - a)
          ];
        }

        function resolveBackground(el: DomEl): [number, number, number] {
          const chain: Array<[number, number, number, number]> = [];
          let cur: DomEl | null = el;
          while (cur) {
            const bg = parseRgba(g.getComputedStyle(cur).backgroundColor);
            if (bg[3] > 0) chain.push(bg);
            if (bg[3] >= 1) break;
            cur = cur.parentElement;
          }
          let base: [number, number, number] = [255, 255, 255];
          for (let i = chain.length - 1; i >= 0; i -= 1) {
            base = compositeOver(chain[i]!, base);
          }
          return base;
        }

        function luminance([r, gVal, b]: [number, number, number]): number {
          const toLin = (c: number) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * toLin(r) + 0.7152 * toLin(gVal) + 0.0722 * toLin(b);
        }

        function contrastOf(selector: string): number {
          const el = g.document.querySelector(selector);
          if (!el) return -1;
          const cs = g.getComputedStyle(el);
          const bg = resolveBackground(el);
          const fg = compositeOver(parseRgba(cs.color), bg);
          const l1 = luminance(fg);
          const l2 = luminance(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }

        return {
          bodyText: contrastOf('.prr-paragraph-body'),
          primaryCta: contrastOf('.prr-btn-primary'),
          blackBar: contrastOf('[data-testid="black-bar"]'),
          piiBadge: contrastOf('.prr-inline-chip-pii'),
          rovoBadge: contrastOf('.prr-inline-chip-rovo'),
          upheldBadge: contrastOf('.prr-inline-chip-upheld'),
          conflictBanner: contrastOf('[data-testid="conflict-banner"]')
        };
      });
    };

    for (const mode of ['light', 'dark'] as const) {
      const ratios = await measureThemeContrast(mode);
      expect(ratios.bodyText, `${mode} body text contrast`).toBeGreaterThanOrEqual(4.5);
      expect(ratios.primaryCta, `${mode} primary CTA contrast`).toBeGreaterThanOrEqual(4.5);
      expect(ratios.blackBar, `${mode} black bar contrast`).toBeGreaterThanOrEqual(15);
      expect(ratios.piiBadge, `${mode} PII badge contrast`).toBeGreaterThanOrEqual(4.5);
      expect(ratios.rovoBadge, `${mode} Rovo badge contrast`).toBeGreaterThanOrEqual(4.5);
      expect(ratios.upheldBadge, `${mode} Upheld badge contrast`).toBeGreaterThanOrEqual(4.5);
      expect(ratios.conflictBanner, `${mode} Conflict banner contrast`).toBeGreaterThanOrEqual(4.5);
    }

    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.consoleErrors).toEqual([]);
    expect(monitors.externalRequests).toEqual([]);
  });
});
