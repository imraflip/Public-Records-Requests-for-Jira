import { expect, test } from '@playwright/test';

const DISCLAIMER = 'Decision support, not legal advice. A person approves every redaction.';

test.describe('Sample proposals, decision-support line and closure gate attachment', () => {
  test('labels seeded proposals as samples and shows the decision-support line', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/');
    const originalPane = page.getByTestId('original-source-pane');
    await expect(originalPane.locator('.prr-inline-chip-rovo').first()).toContainText('[Sample proposal (seeded) ·');
    await expect(originalPane.getByTestId('proposal-source-pill').first()).toContainText('Sample proposal (seeded) · b(4)');
    await expect(originalPane.getByText(/ROVO PROPOSAL/)).toHaveCount(0);
    await expect(originalPane.getByTestId('ai-disclaimer-original')).toHaveText(DISCLAIMER);
    await expect(page.getByTestId('ai-disclaimer-ask')).toHaveText(DISCLAIMER);

    // The live-review paragraph carries no highlight at all: the agent has to find it.
    const live = originalPane.locator('[data-paragraph-id="P-02"]');
    await expect(live).toContainText('medical leave after knee surgery');
    await expect(live.locator('.prr-hl-pii, .prr-hl-rovo, .prr-hl-upheld')).toHaveCount(0);

    // Issue panel: the line sits under the agent button; hidden with the button when Rovo is off.
    await page.goto('/?view=issuePanel&issueKey=PRR-2');
    await expect(page.getByTestId('ai-disclaimer-issue-panel')).toHaveText(DISCLAIMER);
    await page.goto('/?view=issuePanel&issueKey=PRR-2&rovo=false');
    await expect(page.getByTestId('issue-panel-card')).toBeVisible();
    await expect(page.getByTestId('ai-disclaimer-issue-panel')).toHaveCount(0);
  });

  test('shows the sample-data banner after Seed and opens the ingest modal', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/?empty=true');
    await expect(page.getByTestId('sample-data-banner')).toHaveCount(0);
    await page.getByRole('button', { name: /Seed Realistic Demo \(3 Scenarios\)/i }).click();
    const banner = page.getByTestId('sample-data-banner');
    await expect(banner).toContainText('These are sample requests. Import your own record to try it on real content.');
    await banner.getByTestId('sample-banner-import-btn').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await banner.getByTestId('sample-banner-dismiss-btn').click();
    await expect(page.getByTestId('sample-data-banner')).toHaveCount(0);
  });

  test('renders NOT_SEEN, MISSING after a slipped transition, then attach and remove for an admin', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/?gate=NOT_SEEN');
    await page.getByRole('tab', { name: /Closure Gate/i }).click();
    const notice = page.getByTestId('gate-attachment-notice');
    await expect(notice).toHaveAttribute('data-gate', 'NOT_SEEN');
    await expect(notice).toContainText('The Closure Gate has not run in this project yet.');
    await expect(page.getByTestId('gate-sim-heading')).toHaveText('What Jira will enforce once the gate is attached');
    await notice.getByTestId('gate-steps-toggle').click();
    await expect(notice.getByTestId('gate-manual-steps')).toContainText('Company-managed project');
    await expect(notice.getByTestId('gate-manual-steps')).toContainText('Team-managed project');

    // Without the validator, Jira lets the blocked case reach Done.
    await page.getByTestId('load-transitions-btn').click();
    await page.locator('#prr-gate-transition-select').selectOption('31');
    await page.getByTestId('run-transition-btn').click();
    await expect(notice).toHaveAttribute('data-gate', 'MISSING');
    await expect(notice).toContainText('Jira closed this issue although the Closure Gate would block it.');

    // Attach: confirm lists project, workflow, transitions and other projects.
    await notice.getByTestId('attach-gate-btn').click();
    const confirm = page.getByTestId('gate-confirm');
    await expect(confirm).toContainText('Public Records workflow');
    await expect(confirm.getByTestId('gate-plan-transitions')).toContainText('Done');
    await expect(confirm.getByTestId('gate-plan-other-projects')).toContainText('OPS');
    await confirm.getByTestId('confirm-gate-change-btn').click();
    await expect(page.getByTestId('gate-attachment-notice')).toHaveCount(0);
    await expect(page.getByTestId('gate-sim-heading')).toHaveCount(0);

    // Now Jira refuses the blocked transition.
    await page.getByTestId('load-transitions-btn').click();
    await page.locator('#prr-gate-transition-select').selectOption('31');
    await page.getByTestId('run-transition-btn').click();
    await expect(page.getByTestId('transition-rejected')).toContainText('PRR Closure Gate Blocked:');

    // Remove brings the notice back.
    await page.getByTestId('remove-gate-btn').click();
    await page.getByTestId('gate-confirm').getByTestId('confirm-gate-change-btn').click();
    await expect(page.getByTestId('gate-attachment-notice')).toHaveAttribute('data-gate', 'NOT_SEEN');
  });

  test('never offers attach to non-admins or browse-only viewers, who still see the notice', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/?gate=NOT_SEEN&admin=false');
    await page.getByRole('tab', { name: /Closure Gate/i }).click();
    await expect(page.getByTestId('gate-attachment-notice')).toBeVisible();
    await expect(page.getByTestId('attach-gate-btn')).toHaveCount(0);

    await page.goto('/?gate=MISSING&viewer=true');
    await expect(page.getByTestId('gate-attachment-notice')).toHaveAttribute('data-gate', 'MISSING');
    await expect(page.getByTestId('attach-gate-btn')).toHaveCount(0);

    await page.goto('/?view=issuePanel&issueKey=PRR-2&gate=NOT_SEEN&viewer=true');
    await expect(page.getByTestId('gate-attachment-notice')).toBeVisible();
    await expect(page.getByTestId('attach-gate-btn')).toHaveCount(0);
  });
});
