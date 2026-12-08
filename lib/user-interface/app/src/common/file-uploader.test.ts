/**
 * FileUploader's failure classification. The PUT goes straight to S3, so the
 * kind of failure it reports here is the only record anyone gets of why an
 * upload never arrived (see upload-failure.ts).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FileUploader } from "./file-uploader";
import { UploadError } from "./upload-failure";

/** The XHR the uploader created, driven by hand. */
class FakeXhr {
  static last: FakeXhr;
  status = 0;
  readonly listeners = new Map<string, () => void>();
  readonly uploadListeners = new Map<string, (event: { loaded: number }) => void>();
  readonly upload = {
    addEventListener: (name: string, fn: (event: { loaded: number }) => void) => this.uploadListeners.set(name, fn),
  };
  constructor() {
    FakeXhr.last = this;
  }
  open = vi.fn();
  setRequestHeader = vi.fn();
  send = vi.fn();
  addEventListener(name: string, fn: () => void) {
    this.listeners.set(name, fn);
  }
  fire(name: string) {
    this.listeners.get(name)?.();
  }
  progress(loaded: number) {
    this.uploadListeners.get("progress")?.({ loaded });
  }
}

const file = new File(["%PDF-1.4"], "iep.pdf", { type: "application/pdf" });

const start = () =>
  new FileUploader().upload(file, "https://s3.example.test/put", "application/pdf", () => undefined);

const failureOf = async (upload: Promise<boolean>) => {
  const error = await upload.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(UploadError);
  return (error as UploadError).failure;
};

beforeEach(() => {
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("FileUploader", () => {
  test("PUTs the file with its content type and resolves on 200", async () => {
    const upload = start();
    FakeXhr.last.status = 200;
    FakeXhr.last.fire("load");

    await expect(upload).resolves.toBe(true);
    expect(FakeXhr.last.open).toHaveBeenCalledWith("PUT", "https://s3.example.test/put", true);
    expect(FakeXhr.last.setRequestHeader).toHaveBeenCalledWith("Content-Type", "application/pdf");
    expect(FakeXhr.last.send).toHaveBeenCalledWith(file);
  });

  test("an S3 refusal is an http failure with its status", async () => {
    const upload = start();
    FakeXhr.last.status = 403;
    FakeXhr.last.fire("load");

    expect(await failureOf(upload)).toMatchObject({ kind: "http", status: 403 });
  });

  // The 2026-12-08 shape: preflight fine, then no response at all.
  test("no response at all is a network failure, with how far it got", async () => {
    const upload = start();
    FakeXhr.last.progress(2048);
    FakeXhr.last.fire("error");

    const failure = await failureOf(upload);
    expect(failure).toMatchObject({ kind: "network", status: 0, bytesSent: 2048 });
    expect(failure.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test("a failure before any progress says not one byte went out", async () => {
    const upload = start();
    FakeXhr.last.fire("error");

    expect(await failureOf(upload)).toMatchObject({ kind: "network", bytesSent: 0 });
  });

  test.each(["timeout", "abort"])("%s is reported as itself", async (kind) => {
    const upload = start();
    FakeXhr.last.fire(kind);

    expect(await failureOf(upload)).toMatchObject({ kind, status: 0 });
  });
});
