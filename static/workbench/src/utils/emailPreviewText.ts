/**
 * Wording for the email and attachment ingest preview and the record source label.
 */
import type { ResponsiveRecord } from '../types/contracts';

/** "Removed 4 repeated quoted paragraphs." (singular for one); null at zero. */
export function removedRepeatsLine(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? 'Removed 1 repeated quoted paragraph.' : `Removed ${count} repeated quoted paragraphs.`;
}

/** "Removed 3 quoted lines." (singular for one); null at zero. */
export function removedQuotedLinesLine(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? 'Removed 1 quoted line.' : `Removed ${count} quoted lines.`;
}

function messages(count: number): string {
  return count === 1 ? '1 message' : `${count} messages`;
}

/**
 * "Email thread, 3 messages", "Jira attachment: Contract.txt" or, for a file taken from inside
 * an email, "Jira attachment: claim.eml, file Contract.pdf" (plus the message count for an
 * email file); null for other sources.
 */
export function recordSourceLabel(record: Pick<ResponsiveRecord, 'sourceType' | 'attachment' | 'email'>): string | null {
  if (record.sourceType === 'JIRA_ATTACHMENT' && record.attachment) {
    const a = record.attachment;
    const base = a.parentFilename !== undefined ? `Jira attachment: ${a.parentFilename}, file ${a.filename}` : `Jira attachment: ${a.filename}`;
    return record.email ? `${base}, ${messages(record.email.messageCount)}` : base;
  }
  if (record.sourceType === 'EMAIL_PASTE') {
    return record.email ? `Email thread, ${messages(record.email.messageCount)}` : 'Email thread';
  }
  return null;
}

/** "1.2 KB", "850 bytes", "2.0 MB" for the attachment list. */
export function fileSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
