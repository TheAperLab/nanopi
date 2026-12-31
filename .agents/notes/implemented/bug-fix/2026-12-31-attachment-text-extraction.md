# Agent Note: Preserving text at attachment boundaries

Status: implemented

## Problem

Plain PDF streams disappeared during decompression. DOCX manual breaks joined adjacent numbers. A cut at 60,000 UTF-16 units could leave a lone high surrogate in the prompt.

## Decision

The attachment reader distinguishes unfiltered PDF streams from filtered ones, skips image streams and reads self-closing Word break tags. The final clipping step backs up one unit when the cut splits a character.

## Alternatives considered

Treating every decompression failure as plain text can expose compressed binary data as text. Counting Unicode code points would keep pairs intact but change the existing size limit and require a different budget in the spreadsheet reader.

## Consequences

Clipped text can end one unit below the limit. PDF extraction still only handles the supported text operators and plain or deflated content. It does not perform OCR.

## Testing

`packages/webui/test/attachments.test.ts` covers a mixed PDF, manual breaks and a supplementary character at the clipping boundary.
