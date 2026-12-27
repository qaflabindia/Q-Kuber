/** Content types the extraction model (Claude vision) accepts directly; not HEIC/HEIF. */
export const DOCUMENT_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const;
export type DocumentContentType = (typeof DOCUMENT_CONTENT_TYPES)[number];
export const isDocumentContentType = (s: string): s is DocumentContentType => (DOCUMENT_CONTENT_TYPES as readonly string[]).includes(s);

/** A phone photo or a scanned PDF is a few MB; well past the CSV route's 2 MB, short of anything needing chunked upload. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
