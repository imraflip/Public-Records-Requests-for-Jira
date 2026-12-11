import { expect, test } from '@playwright/test';

test.describe('Refused agent suggestion note', () => {
  test('shows the count on the record for editors and nowhere for viewers or the issue panel', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/');
    const note = page.getByTestId('original-source-pane').getByTestId('refusal-note');
    await expect(note).toHaveText(
      '2 agent suggestions were refused because the quote was not exact. 1 more was refused for a wrong paragraph or exemption code.'
    );

    // Other cases carry no count, so the note is hidden there.
    await page.locator('select.prr-case-selector').selectOption('PRR-3');
    await expect(page.getByTestId('refusal-note')).toHaveCount(0);

    await page.goto('/?viewer=true');
    await expect(page.getByTestId('readonly-case-summary')).toBeVisible();
    await expect(page.getByTestId('refusal-note')).toHaveCount(0);
    await expect(page.getByText(/agent suggestions? (was|were) refused/)).toHaveCount(0);

    await page.goto('/?view=issuePanel&issueKey=PRR-2');
    await expect(page.getByTestId('issue-panel-card')).toBeVisible();
    await expect(page.getByText(/agent suggestions? (was|were) refused/)).toHaveCount(0);
  });
});
