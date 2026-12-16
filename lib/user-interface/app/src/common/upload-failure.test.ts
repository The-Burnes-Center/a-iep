import { afterEach, describe, expect, test, vi } from "vitest";
import { buildUploadFailureReport } from "./upload-failure";

const FAILURE = { kind: "network" as const, status: 0, elapsedMs: 1840, bytesSent: 0 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildUploadFailureReport", () => {
  test("adds the file's size and type, and that it can still be read", async () => {
    const file = new File(["%PDF-1.4 body"], "iep.pdf", { type: "application/pdf" });

    const report = await buildUploadFailureReport(file, "application/pdf", FAILURE);

    expect(report).toEqual({
      ...FAILURE,
      fileSize: file.size,
      fileType: "application/pdf",
      fileReadable: true,
      online: navigator.onLine,
    });
  });

  // A file picked from a cloud provider can stop being readable after it was
  // picked. That is the case this field exists to tell apart.
  test("says so when the browser can no longer read the file", async () => {
    const file = new File(["%PDF-1.4"], "iep.pdf", { type: "application/pdf" });
    vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(function (this: FileReader) {
      this.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>);
    });

    const report = await buildUploadFailureReport(file, "application/pdf", FAILURE);

    expect(report.fileReadable).toBe(false);
  });

  test("never carries the file's name", async () => {
    const file = new File(["x"], "Nadia-IEP.pdf", { type: "application/pdf" });

    const report = await buildUploadFailureReport(file, "application/pdf", FAILURE);

    expect(JSON.stringify(report)).not.toContain("Nadia");
  });
});
