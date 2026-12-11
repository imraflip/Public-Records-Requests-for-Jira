import { expect, test, type Page } from '@playwright/test';

/** Three messages, newest first: four repeated paragraphs and two quoted lines. */
const THREAD = [
  'Thanks both. Risk will open a claim file for the trailer owner.',
  'Send further photographs to claims.desk@cityworks.example so they stay with the claim.',
  'Plow 14 is out of service until the mirror bracket is replaced.',
  'Dispatch confirmed the contact on the Route 9 run.',
  '> Older quoted line one\n> Older quoted line two',
  '-----Original Message-----',
  'From: Marcus Hale, Fleet Manager\nSent: Tuesday 9:15 AM\nTo: Dana Ortiz\nSubject: RE: Plow 14 trailer contact',
  'Plow 14 is out of service until the mirror bracket is replaced.',
  'Dispatch confirmed the contact on the Route 9 run.',
  'The operator called the dispatch desk at (555) 381-4410 right after the contact.',
  '-----Original Message-----',
  'From: Priya Nand, Dispatch\nSent: Tuesday 6:42 AM\nTo: Marcus Hale, Fleet Manager\nSubject: Plow 14 trailer contact',
  'Dispatch confirmed the contact on the Route 9 run.',
  'The operator called the dispatch desk at (555) 381-4410 right after the contact.'
].join('\n\n');

const EML = [
  'From: Dana Ortiz <dana.ortiz@risk.example>',
  'To: Marcus Hale <marcus.hale@fleet.example>',
  'Subject: Re: Plow 14 claim',
  'Date: Tue, 3 Feb 2026 10:05:00 +0000',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Thanks Marcus, the claim is open.',
  '',
  'On Tue, 3 Feb 2026 at 09:15, Marcus Hale <marcus.hale@fleet.example> wrote:',
  '> Plow 14 is out of service.',
  '',
  'Plow 14 is out of service until the mirror bracket is replaced.',
  ''
].join('\r\n');

async function openIngest(page: Page, query = ''): Promise<void> {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`/${query}`);
  await expect(page.getByTestId('original-source-pane')).toBeVisible();
  await page.getByRole('button', { name: /Ingest Record/i }).click();
}

test.describe('Email and attachment ingestion', () => {
  test('paste an email: three cards, the removed count, an editable title, then a saved record with the email label', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await openIngest(page);
    await page.getByTestId('ingest-tab-EMAIL_PASTE').click();
    const primary = page.getByTestId('ingest-primary');
    await expect(primary).toHaveText('Preview');
    await expect(primary).toBeDisabled();
    await page.getByTestId('email-paste-text').fill(THREAD);
    await primary.click();

    const cards = page.getByTestId('email-card');
    await expect(cards).toHaveCount(3);
    await expect(page.getByTestId('ingest-removed-repeats')).toHaveText('Removed 4 repeated quoted paragraphs.');
    await expect(page.getByTestId('ingest-removed-quoted')).toHaveText('Removed 2 quoted lines.');
    await expect(cards.nth(0)).toContainText('Message 1');
    await expect(cards.nth(0).getByTestId('email-card-from')).toHaveText('Priya Nand, Dispatch');
    await expect(cards.nth(0)).toContainText('Tuesday 6:42 AM');
    await expect(cards.nth(0)).toContainText('Plow 14 trailer contact');
    await expect(cards.nth(1)).toContainText('Plow 14 is out of service until the mirror bracket is replaced.');
    await expect(cards.nth(1)).not.toContainText('Dispatch confirmed the contact');
    await expect(page.getByTestId('preview-title')).toHaveValue('RE: Plow 14 trailer contact');

    // Back keeps the text; preview again returns the same cards.
    await page.getByTestId('preview-back').click();
    await expect(page.getByTestId('email-paste-text')).toHaveValue(THREAD);
    await primary.click();
    await expect(cards).toHaveCount(3);

    await page.getByTestId('preview-title').fill('Plow 14 email thread');
    await expect(primary).toHaveText('Save record');
    await primary.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const pane = page.getByTestId('original-source-pane');
    await expect(pane.getByTestId('record-source-label')).toHaveText('Email thread, 3 messages');
    await expect(pane).toContainText('Plow 14 email thread');
    await expect(pane.locator('[data-paragraph-id="P-01"]')).toContainText(
      'Message 1 | From: Priya Nand, Dispatch | To: Marcus Hale, Fleet Manager | Date: Tuesday 6:42 AM | Subject: Plow 14 trailer contact'
    );
    await expect(pane.locator('[data-paragraph-id="P-06"]')).toContainText('Message 3');
    await expect(page.locator('[aria-live="polite"]')).toContainText('2 PII hits detected');
    expect(errors).toEqual([]);
  });

  test('a single repeat uses the singular and no quoted line hides the second sentence', async ({ page }) => {
    await openIngest(page);
    await page.getByTestId('ingest-tab-EMAIL_PASTE').click();
    await page.getByTestId('email-paste-text').fill('Same line.\n\nFrom: A\nSent: Monday\n\nSame line.\n\nOlder only.');
    await page.getByTestId('ingest-primary').click();
    await expect(page.getByTestId('ingest-removed-repeats')).toHaveText('Removed 1 repeated quoted paragraph.');
    await expect(page.getByTestId('ingest-removed-quoted')).toHaveCount(0);
    await expect(page.getByTestId('email-card')).toHaveCount(1);
  });

  test('a dropped .eml and the file button both preview the message cards', async ({ page }) => {
    await openIngest(page);
    await page.getByTestId('ingest-tab-EMAIL_PASTE').click();

    const transfer = await page.evaluateHandle((text) => {
      // Runs in the browser; the test project is typed without the DOM library.
      const g = globalThis as unknown as {
        DataTransfer: new () => { items: { add(file: unknown): void } };
        File: new (parts: string[], name: string, options: { type: string }) => unknown;
      };
      const dt = new g.DataTransfer();
      dt.items.add(new g.File([text], 'claim.eml', { type: 'message/rfc822' }));
      return dt;
    }, EML);
    await page.getByTestId('eml-drop-zone').dispatchEvent('drop', { dataTransfer: transfer });
    const cards = page.getByTestId('email-card');
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(1).getByTestId('email-card-from')).toHaveText('Dana Ortiz <dana.ortiz@risk.example>');
    await expect(cards.nth(0).getByTestId('email-card-from')).toHaveText('Marcus Hale <marcus.hale@fleet.example>');
    await expect(page.getByTestId('ingest-removed-quoted')).toHaveText('Removed 1 quoted line.');
    await expect(page.getByTestId('preview-title')).toHaveValue('Re: Plow 14 claim');

    await page.getByTestId('preview-back').click();
    await expect(page.getByTestId('eml-drop-zone')).toContainText('Loaded claim.eml');
    await page.getByTestId('eml-file-input').setInputFiles({ name: 'other.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await expect(page.getByTestId('eml-file-note')).toHaveText('Only .eml files can be dropped here. Use Jira attachment for other files.');
    await page.getByTestId('eml-file-input').setInputFiles({ name: 'claim.eml', mimeType: 'message/rfc822', buffer: Buffer.from(EML) });
    await expect(cards).toHaveCount(2);
  });

  test('a dropped .eml over 2 MB is refused in the browser', async ({ page }) => {
    await openIngest(page);
    await page.getByTestId('ingest-tab-EMAIL_PASTE').click();
    await page.getByTestId('eml-file-input').setInputFiles({ name: 'huge.eml', mimeType: 'message/rfc822', buffer: Buffer.alloc(2_097_153, 0x61) });
    await expect(page.getByTestId('eml-file-note')).toHaveText('This file is larger than 2 MB.');
    await expect(page.getByTestId('email-card')).toHaveCount(0);
  });

  test('Jira attachment: lists files, disables the unsupported one with its hint, previews and saves the text file', async ({ page }) => {
    await openIngest(page);
    await page.getByTestId('ingest-tab-JIRA_ATTACHMENT').click();
    await expect(page.getByTestId('attachment-issue-key')).toHaveValue('PRR-2');
    await page.getByTestId('load-attachments').click();

    const items = page.getByTestId('attachment-item');
    await expect(items).toHaveCount(5);
    await expect(items.nth(0)).toContainText('Dispatch notes.txt');
    await expect(items.nth(0)).toContainText('Priya Nand');
    await expect(items.nth(1)).toContainText('Scene photo.png');
    await expect(items.nth(1).getByRole('radio')).toBeDisabled();
    await expect(items.nth(1).getByTestId('attachment-refusal')).toHaveText('Only .eml, .msg, .pdf, .docx, .txt and .html files can be imported.');

    await items.nth(0).getByRole('radio').check();
    await page.getByTestId('ingest-primary').click();
    const cards = page.getByTestId('email-card');
    await expect(cards).toHaveCount(1);
    await expect(cards.nth(0)).toContainText('File text');
    await expect(page.getByTestId('ingest-removed')).toHaveCount(0);
    await expect(page.getByTestId('preview-title')).toHaveValue('Dispatch notes.txt');
    await page.getByTestId('ingest-primary').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('original-source-pane').getByTestId('record-source-label')).toHaveText('Jira attachment: Dispatch notes.txt');
  });

  test('Jira attachment: files inside an email are listed under it and import with the email in the label', async ({ page }) => {
    await openIngest(page);
    await page.getByTestId('ingest-tab-JIRA_ATTACHMENT').click();
    await page.getByTestId('load-attachments').click();
    const children = page.getByTestId('attachment-child');
    await expect(children).toHaveCount(3);
    await expect(children.nth(0)).toContainText('Contract.pdf');
    await expect(children.nth(0)).toContainText('inside Plow 14 claim.eml');
    await expect(children.nth(0)).toHaveClass(/prr-attachment-nested/);
    await expect(children.nth(2)).toContainText('Damage photo.png');
    await expect(children.nth(2).getByRole('radio')).toBeDisabled();
    await expect(children.nth(2).getByTestId('attachment-refusal')).toHaveText('Only .eml, .msg, .pdf, .docx, .txt and .html files can be imported.');

    await children.nth(0).getByRole('radio').check();
    await page.getByTestId('ingest-primary').click();
    await expect(page.getByTestId('email-card').nth(0)).toContainText('vendor@repairs.example');
    await expect(page.getByTestId('preview-title')).toHaveValue('Contract.pdf');
    await expect(page.getByTestId('ingest-parts')).toHaveCount(0);
    await page.getByTestId('ingest-primary').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('original-source-pane').getByTestId('record-source-label')).toHaveText('Jira attachment: Plow 14 claim.eml, file Contract.pdf');
  });

  test('Jira attachment: a long file previews as 3 records with part markers and saves 3 record tabs', async ({ page }) => {
    await openIngest(page);
    await page.getByTestId('ingest-tab-JIRA_ATTACHMENT').click();
    await page.getByTestId('load-attachments').click();
    await page.getByTestId('attachment-item').filter({ hasText: 'Fleet maintenance log.txt' }).getByRole('radio').check();
    await page.getByTestId('ingest-primary').click();
    await expect(page.getByTestId('ingest-parts')).toHaveText('This file will be saved as 3 records.');
    const markers = page.getByTestId('part-marker');
    await expect(markers).toHaveText(['Part 1 of 3', 'Part 2 of 3', 'Part 3 of 3']);
    await page.getByTestId('preview-title').fill('Fleet log');
    await page.getByTestId('ingest-primary').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    for (const n of [1, 2, 3]) await expect(page.getByRole('tab', { name: new RegExp(`Fleet log, part ${n} of 3`) })).toBeVisible();
    await page.getByRole('tab', { name: /Fleet log, part 2 of 3/ }).click();
    await expect(page.getByTestId('original-source-pane').locator('[data-paragraph-id="P-01"]')).toBeVisible();
  });

  test('Jira attachment: a scanned PDF is refused with the sentence and nothing is saved', async ({ page }) => {
    await openIngest(page);
    await page.getByTestId('ingest-tab-JIRA_ATTACHMENT').click();
    await page.getByTestId('load-attachments').click();
    await page.getByTestId('attachment-item').filter({ hasText: 'Scanned permit.pdf' }).getByRole('radio').check();
    await page.getByTestId('ingest-primary').click();
    await expect(page.getByTestId('ingest-error')).toContainText('This PDF has no text layer. Scanning text from images is not supported.');
    await expect(page.getByTestId('ingest-preview')).toHaveCount(0);
  });

  test('the sample email record on the hold case carries its label and PII hits', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/');
    await page.locator('select.prr-case-selector').selectOption('PRR-3');
    await page.getByRole('tab', { name: /Record 2: Email thread: Plow 14 trailer contact/ }).click();
    const pane = page.getByTestId('original-source-pane');
    await expect(pane.getByTestId('record-source-label')).toHaveText('Email thread, 3 messages');
    await expect(pane.locator('[data-paragraph-id="P-03"]')).toContainText('(555) 381-4410');
    await expect(pane.locator('[data-paragraph-id="P-08"]')).toContainText('claims.desk@cityworks.example');
  });

  test('viewers get no ingest path', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/?viewer=true');
    await expect(page.getByTestId('readonly-case-summary')).toBeVisible();
    await expect(page.getByRole('button', { name: /Ingest Record/i })).toHaveCount(0);
    await expect(page.getByTestId('eml-drop-zone')).toHaveCount(0);
  });
});
