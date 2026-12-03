# Security Policy

NetraShield's central promise is that raw personal data, credentials and unredacted screenshots never leave the device. A way to break that promise is the most important kind of bug we can hear about.

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's [private vulnerability reporting](https://github.com/Gauravkkaushal/Browser-s-Agent/security/advisories/new) or email **Gaurav457th@gmail.com**. Useful reports include:

- PII, a password or an unmasked screenshot reaching the server or a model provider
- a page that can make the agent act without the approvals the policy engine requires (prompt injection, spoofed recipients)
- a website reaching the local server's private endpoints

You can expect an acknowledgement within 3 days and a fix or a plan within 14 days for confirmed issues.

## What is in place

- On-device redaction with checksum-validated detectors (Aadhaar/Verhoeff, cards/Luhn), OCR re-verification of the redacted screenshot, fail-closed when a leak is detected
- Face blur and QR masking by location only (QR content is never decoded)
- Prompt-injection sanitizer and a deterministic allow / confirm / deny policy engine; sending a message always needs a live human
- Bearer-token sessions per runtime; the local server accepts browser requests only from Chrome extensions and localhost pages (or only your extension when `EXTENSION_ID` is set)
- Hash-chained audit log of agent actions
- Architectural gates, CodeQL, `npm audit` and `pip-audit` in CI; Dependabot updates

## Supported versions

Only the latest release receives security fixes.
