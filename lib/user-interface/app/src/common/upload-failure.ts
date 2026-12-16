/**
 * Why a browser-to-S3 upload failed, in a form the server can log.
 *
 * The file goes straight from the browser to S3 on a presigned URL, so when
 * that PUT fails the server never hears why. A prod failure on 2026-12-08 left
 * nothing but a CORS preflight in CloudTrail. FileUploader rejects with an
 * UploadError carrying what the request itself saw; buildUploadFailureReport
 * adds what only the page can tell (was the file still readable, was the
 * device online) before it is posted to the upload endpoint.
 *
 * Kept apart from file-uploader.ts because several page tests replace that
 * module wholesale, and this one must stay real for the page to use it.
 */

import { readBlobAsArrayBuffer } from './pdf-encryption';

export type UploadFailureKind = 'network' | 'http' | 'timeout' | 'abort';

export interface UploadFailure {
  readonly kind: UploadFailureKind;
  /** The HTTP status, or 0 when no response arrived at all. */
  readonly status: number;
  readonly elapsedMs: number;
  /** The last upload progress reading: 0 means not one byte went out. */
  readonly bytesSent: number;
}

export interface UploadFailureReport extends UploadFailure {
  readonly fileSize: number;
  readonly fileType: string;
  /** false when the browser can no longer read the picked file. */
  readonly fileReadable: boolean;
  readonly online: boolean;
}

export class UploadError extends Error {
  readonly failure: UploadFailure;

  constructor(failure: UploadFailure) {
    super(`Upload failed: ${failure.kind}, status ${failure.status}`);
    this.name = 'UploadError';
    this.failure = failure;
  }
}

/**
 * A file picked from a cloud provider (Google Drive on Android, say) can stop
 * being readable after it was picked, which fails the PUT before a byte is
 * sent. Reading one byte now tells that apart from a network fault.
 */
const isReadable = async (file: Blob): Promise<boolean> => {
  try {
    await readBlobAsArrayBuffer(file.slice(0, 1));
    return true;
  } catch {
    return false;
  }
};

export async function buildUploadFailureReport(
  file: File,
  fileType: string,
  failure: UploadFailure,
): Promise<UploadFailureReport> {
  return {
    ...failure,
    fileSize: file.size,
    fileType,
    fileReadable: await isReadable(file),
    online: navigator.onLine,
  };
}
