# Exemption codes

Use only a code that `validExemptionCodes` returns. Today that list is:

| Code | Covers | Typical text |
| --- | --- | --- |
| `b(1)` | Classified national defense or foreign policy information | Properly classified security material |
| `b(2)` | Internal personnel rules and practices | Purely internal staff rules |
| `b(3)` | Information another statute bars from release | Text a specific law protects |
| `b(4)` | Trade secrets and confidential commercial or financial information | Vendor pricing methods, vendor bank details |
| `b(5)` | Privileged inter-agency or intra-agency memoranda | Draft opinions, legal advice, attorney work product |
| `b(6)` | Personal privacy | Medical details, personal identifiers, personal bank or card numbers |
| `b(7)(A)` | Law enforcement: pending proceedings | Text that could interfere with an open investigation |
| `b(7)(C)` | Law enforcement: personal privacy | Names and details of people in enforcement records |
| `b(7)(E)` | Law enforcement: techniques and procedures | Investigative methods and guidelines |
| `STATE-PII` | Personal identifiers protected by state or local law | Local identifier numbers |

## Choosing between close codes

- A person's own bank or card number is `b(6)`. A company's bank or routing number is `b(4)`.
- A staff opinion about a decision not yet made is `b(5)`. The final decision itself is usually releasable.
- Personal details in a law enforcement file are `b(7)(C)`; elsewhere they are `b(6)`.

## Rationale examples

Name the harm by category. Never repeat the quote or a number from the record.

- `b(6)`: "Medical information about a named employee whose release would invade personal privacy."
- `b(4)`: "Confidential vendor pricing method supplied in confidence that would harm the vendor's competitive position."
- `b(5)`: "Predecisional engineering opinion that is part of the agency's deliberative process."
