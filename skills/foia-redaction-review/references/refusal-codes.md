# Refusal codes from `prr-propose-redaction`

The tool checks every proposal before anything is stored. A refused proposal stores no redaction. The four codes marked "counted" add one to the refused-suggestion count that the officer sees on the record.

| Code | Counted | What went wrong | Fix it once |
| --- | --- | --- | --- |
| `NON_VERBATIM_QUOTE` | Yes | `exactQuote` is not an exact part of the paragraph | Copy the exact words from `targetParagraphText` and retry |
| `EMPTY_QUOTE` | Yes | `exactQuote` is empty or only spaces | Copy the exact words from `targetParagraphText` and retry |
| `INVALID_EXEMPTION_CODE` | Yes | The code is not in `validExemptionCodes` | Pick a code from `validExemptionCodes` and retry |
| `PARAGRAPH_NOT_FOUND` | Yes | `paragraphId` is not in the record | Pick one from `availableParagraphIds` and retry |
| `RATIONALE_TOO_SHORT` | No | The rationale is under 12 characters | Write one full sentence about the harm |
| `RATIONALE_CONTAINS_QUOTE` | No | The rationale repeats sensitive text | Describe the harm by category, with no quoted words or digits |
| `RECORD_NOT_FOUND` | No | `recordId` is not in the case | Pick one from `availableRecordIds` |
| `CASE_SEALED` | No | The records were already released | Stop proposing; the case is read-only |
| `CASE_LOCKED_FOR_RELEASE` | No | The case is marked ready for release | Stop proposing; an officer must return it to review first |
| `INSUFFICIENT_PERMISSION` | No | The person lacks browse or edit permission on the issue | Tell them; do not retry |

## Results that are not refusals

- `alreadyUpheld: true`: an officer already withheld that text. Nothing new was created. Say so and continue.
- `deduplicated: true`: the same pending proposal already exists. Nothing new was created.
