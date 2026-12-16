import { UploadError, type UploadFailureKind } from './upload-failure';

export class FileUploader {
  // PUTs a file to a signed S3 upload URL, reporting progress as it goes.
  // Resolves on a 200 or 204. Anything else rejects with an UploadError that
  // says what kind of failure it was, which the page reports to the server.
  upload(
    file: File,
    url: string,
    type: string,
    onProgress: (uploaded: number) => void
  ): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const startedAt = Date.now();
      let bytesSent = 0;

      const fail = (kind: UploadFailureKind) => {
        reject(new UploadError({
          kind,
          status: xhr.status,
          elapsedMs: Date.now() - startedAt,
          bytesSent,
        }));
      };

      // load fires for every HTTP response, error ones included; error,
      // timeout and abort fire when there was no response at all.
      xhr.addEventListener('load', () => {
        if (xhr.status === 200 || xhr.status === 204) {
          resolve(true);
        } else {
          fail('http');
        }
      });
      xhr.addEventListener('error', () => fail('network'));
      xhr.addEventListener('timeout', () => fail('timeout'));
      xhr.addEventListener('abort', () => fail('abort'));

      xhr.open("PUT", url, true);
      xhr.setRequestHeader("Content-Type", type);
      xhr.upload.addEventListener("progress", (event) => {
        bytesSent = event.loaded;
        onProgress(event.loaded);
      });
      xhr.send(file);
    });
  }
}
