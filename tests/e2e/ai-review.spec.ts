import { expect, test } from '@playwright/test';

const DISCLAIMER = 'Decision support, not legal advice. A person approves every redaction.';

test.describe('In-app AI review', () => {
  test('walks queued, running and done, adds pending AI review proposals and shows the dropped count', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/');
    const pane = page.getByTestId('original-source-pane');
    const button = pane.getByTestId('ai-review-record-btn');
    await expect(button).toHaveText('Review with AI');
    await expect(pane.getByTestId('ai-disclaimer-original')).toHaveText(DISCLAIMER);
    await expect(pane.getByTestId('ai-disclaimer-original')).toHaveCount(1);
    await expect(page.getByTestId('ai-review-all-btn')).toHaveText('Review all records');
    const pills = pane.getByTestId('proposal-source-pill');
    await expect(pills.first()).toBeVisible();
    const pillsBefore = await pills.count();

    await button.click();
    const status = pane.getByTestId('ai-review-status');
    await expect(status).toHaveText('Reviewing paragraphs 1 to 5 of 9');
    await expect(button).toBeDisabled();
    await expect(status).toHaveText('Reviewing paragraphs 6 to 9 of 9', { timeout: 10_000 });
    await expect(status).toHaveText('AI review added 2 proposals for a person to review.', { timeout: 10_000 });
    await expect(status).toHaveAttribute('data-tone', 'success');
    await expect(button).toBeEnabled();

    await expect(pills).toHaveCount(pillsBefore + 2);
    await expect(pane.getByTestId('proposal-source-pill').filter({ hasText: 'AI REVIEW PROPOSAL' })).toHaveCount(2);
    await expect(pane.getByTestId('ai-dropped-note')).toHaveText(
      '1 AI review suggestion was dropped because the quoted text was not found in the record.'
    );
    // The agent's own refusal line is unchanged and separate.
    await expect(pane.getByTestId('refusal-note')).toHaveText(
      '2 agent suggestions were refused because the quote was not exact. 1 more was refused for a wrong paragraph or exemption code.'
    );
  });

  test('shows the failure text when the review cannot finish', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/?aiReview=fail');
    const pane = page.getByTestId('original-source-pane');
    await expect(pane.getByTestId('proposal-source-pill').first()).toBeVisible();
    const pillsBefore = await pane.getByTestId('proposal-source-pill').count();
    await page.getByTestId('ai-review-all-btn').click();
    const status = pane.getByTestId('ai-review-status');
    await expect(status).toHaveText('The AI review could not finish. Nothing was changed. Try again.', { timeout: 10_000 });
    await expect(status).toHaveAttribute('data-tone', 'danger');
    await expect(pane.getByTestId('proposal-source-pill')).toHaveCount(pillsBefore);
    await expect(pane.getByTestId('ai-dropped-note')).toHaveCount(0);
  });

  test('shows the cap and unavailable texts on start', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/?aiReview=cap');
    await page.getByTestId('ai-review-record-btn').click();
    await expect(page.getByTestId('ai-review-status')).toHaveText('The daily AI review limit for this site is reached. Try again tomorrow.');

    await page.goto('/?aiReview=unavailable');
    await page.getByTestId('ai-review-record-btn').click();
    await expect(page.getByTestId('ai-review-status')).toHaveText('AI review is not available on this site.');
    await expect(page.getByTestId('original-source-pane')).toBeVisible();
  });

  test('offers no AI review to viewers, on sealed cases, or in the issue panel', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/');
    await page.locator('select.prr-case-selector').selectOption('PRR-1');
    await expect(page.getByTestId('original-source-pane')).toBeVisible();
    await expect(page.getByTestId('ai-review-record-btn')).toHaveCount(0);
    await expect(page.getByTestId('ai-review-all-btn')).toHaveCount(0);

    await page.goto('/?viewer=true');
    await expect(page.getByTestId('readonly-case-summary')).toBeVisible();
    await expect(page.getByTestId('ai-review-record-btn')).toHaveCount(0);
    await expect(page.getByTestId('ai-review-all-btn')).toHaveCount(0);

    await page.goto('/?view=issuePanel&issueKey=PRR-2');
    await expect(page.getByTestId('issue-panel-card')).toBeVisible();
    await expect(page.getByText('Review with AI')).toHaveCount(0);
    await expect(page.getByText('Review all records')).toHaveCount(0);
  });
});
