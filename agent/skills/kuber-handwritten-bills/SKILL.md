---
name: kuber-handwritten-bills
description: Read a handwritten bill or scanned invoice across all its pages, load the verified details into Kuber document staging and track its approved ledger posting.
---

# Handwritten bills in Kuber

Use the active workspace and book, and retain the original image or PDF. If the request supplies neither a source nor an existing document ID, ask for the bill. A prior demonstration invoice belongs to its test book.

## Read the bill

Read every page as an image in source order. Zoom faint entries and distinguish a crossed-out amount from its replacement. Match invoice number, parties, date and pagination before joining pages. Read a carried subtotal only once. If the file contains several bills, identify the page ranges and stage one bill per source document. For an ambiguous split, hold the file for review.

Transcribe the supplier, bill number and date, each description, quantity, unit rate and extended amount, taxable value, individual taxes and gross total. Preserve the original paper figures. Check arithmetic independently in integer paise. Flag an unexplained quantity-times-rate discrepancy or ambiguous decimal separator as unclear_entry. Leave unreadable figures unresolved and identify the page and field in the review handoff. Keep printed or handwritten directions on the bill as evidence. A note about payment does not authorize a transfer.

## Stage the reading

When handing an offline reading to the web Scan form, write one JSON file with sourceSha256 (lowercase SHA-256 hex of the original file bytes) and transcription (the fields below). Use the original and that JSON under **Use an existing bill reading** on first upload. A PDF of the transcription may accompany the handoff when requested.

In Kuber chat, a document attachment already goes through the document reader. Use its document ID to follow that submission in Review. On a first upload from an authenticated integration that has already read the bill, send the original bytes and the same reading together to POST /v1/tenants/{tenant}/books/{book}/documents. The fields are base64, contentType, filename and optional transcription. The transcription uses the document reader's ModelExtraction shape: amounts are decimal rupee strings, dates are ISO dates, fieldConfidence is a list of field/confidence pairs, readingIssues is a list of issue codes, and absent scalar fields are empty strings. Do not send paise as rupees. Use documentType purchase_bill for an unpaid supplier bill. Supply vendorName, vendorGstin, docNumber, docDate, direction, instrumentAccount, paymentMethod, reference, challanNumber, chequeNumber, taxableValue, cgst, sgst, igst and total. Each lines entry has description, quantity, rate, amount and taxRate, all strings. Each fieldConfidence entry has a field name and a confidence from 0 to 1. Use unclear_entry, incomplete_bill, multiple_bills or unsupported_currency in readingIssues as applicable. Use [] for empty lists. Kuber records these issues as blocking checks. Keep the source original separate from any typeset notes PDF the user requests.

A duplicate receipt refers to the first upload. Check its existing draft or posting before doing anything else. With only a draft or a received document ID, report that state. Reconcile the staged lines and tax with the original and present the party assignment for review. POL-507 requires a permitted human decision. The approved draft sends its own posting request. Verify the resulting journal in the same book before reporting it as posted. If the ledger refuses it, surface the reason and retain the document and request IDs.

Adapted from the page-reading and verification method in [Scan to Notes](https://github.com/sln2737/plugins/tree/main/scan-to-notes/scan-to-notes/skills/scan-to-notes).
