import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { processFastStartFile, validateInputFile } from "./utils.ts";
import type { ProcessFastStartProgress } from "./utils.ts";
import "./App.css";

type JobStatus =
  | "queued"
  | "checking"
  | "loading"
  | "processing"
  | "done"
  | "error";

interface OutputInfo {
  blobUrl: string;
  filename: string;
  mimeType: string;
  size: number;
}

interface BatchJob {
  id: string;
  file: File;
  status: JobStatus;
  progress: number;
  error?: string;
  retryable: boolean;
  output?: OutputInfo;
}

let nextJobId = 0;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) return `${kilobytes.toFixed(1)} KB`;
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

function getErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  if (typeof cause === "string" && cause.length > 0) return cause;

  if (cause && typeof cause === "object" && "message" in cause) {
    const message = (cause as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }

  const fallback = String(cause);
  return fallback === "[object Object]" ? "Unknown processing error." : fallback;
}

function getStatusLabel(job: BatchJob): string {
  switch (job.status) {
    case "queued":
      return "Queued";
    case "checking":
      return "Checking file";
    case "loading":
      return "Loading FFmpeg";
    case "processing":
      return "Converting";
    case "done":
      return "Ready";
    case "error":
      return "Failed";
  }
}

function createJob(file: File): BatchJob {
  try {
    validateInputFile(file);
    return {
      id: `${Date.now()}-${nextJobId++}`,
      file,
      status: "queued",
      progress: 0,
      retryable: true,
    };
  } catch (cause: unknown) {
    return {
      id: `${Date.now()}-${nextJobId++}`,
      file,
      status: "error",
      progress: 0,
      error: getErrorMessage(cause),
      retryable: false,
    };
  }
}

function App() {
  const [jobs, setJobs] = useState<BatchJob[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const mountedRef = useRef(true);
  const runningRef = useRef(false);
  const outputUrlsRef = useRef(new Set<string>());

  useEffect(() => {
    mountedRef.current = true;
    const outputUrls = outputUrlsRef.current;

    return () => {
      mountedRef.current = false;
      for (const url of outputUrls) URL.revokeObjectURL(url);
      outputUrls.clear();
    };
  }, []);

  const revokeOutput = useCallback((output?: OutputInfo) => {
    if (!output) return;
    URL.revokeObjectURL(output.blobUrl);
    outputUrlsRef.current.delete(output.blobUrl);
  }, []);

  const clearOutputUrls = useCallback(() => {
    for (const url of outputUrlsRef.current) URL.revokeObjectURL(url);
    outputUrlsRef.current.clear();
  }, []);

  const updateJob = useCallback(
    (id: string, updates: Partial<BatchJob>) => {
      if (!mountedRef.current) return;
      setJobs((current) =>
        current.map((job) => (job.id === id ? { ...job, ...updates } : job)),
      );
    },
    [],
  );

  const runJob = useCallback(
    async (job: BatchJob): Promise<void> => {
      if (!mountedRef.current) return;
      revokeOutput(job.output);
      updateJob(job.id, {
        status: "checking",
        progress: 0,
        error: undefined,
        output: undefined,
      });

      try {
        const result = await processFastStartFile(job.file, {
          onProgress: (event: ProcessFastStartProgress) => {
            updateJob(job.id, {
              status: event.phase,
              progress: event.progress ?? 0,
            });
          },
        });

        if (!mountedRef.current) return;
        const blobUrl = URL.createObjectURL(result.blob);
        outputUrlsRef.current.add(blobUrl);
        updateJob(job.id, {
          status: "done",
          progress: 1,
          error: undefined,
          retryable: true,
          output: {
            blobUrl,
            filename: result.filename,
            mimeType: result.mimeType,
            size: result.blob.size,
          },
        });
      } catch (cause: unknown) {
        if (!mountedRef.current) return;
        const message = getErrorMessage(cause);
        console.error(`Batch conversion failed for ${job.file.name}`, cause);
        updateJob(job.id, {
          status: "error",
          progress: 0,
          error: message,
          retryable: !/already fast-start optimized/i.test(message),
          output: undefined,
        });
      }
    },
    [revokeOutput, updateJob],
  );

  const runJobs = useCallback(
    (targets: BatchJob[]) => {
      if (targets.length === 0 || runningRef.current) return;
      runningRef.current = true;
      setBatchRunning(true);

      void Promise.all(targets.map((job) => runJob(job))).finally(() => {
        runningRef.current = false;
        if (mountedRef.current) setBatchRunning(false);
      });
    },
    [runJob],
  );

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const selectedFiles = Array.from(event.currentTarget.files ?? []);
      clearOutputUrls();
      setJobs(selectedFiles.map(createJob));
      event.currentTarget.value = "";
    },
    [clearOutputUrls],
  );

  const handleConvert = useCallback(() => {
    runJobs(jobs.filter((job) => job.status === "queued"));
  }, [jobs, runJobs]);

  const handleRetry = useCallback(
    (id: string) => {
      const job = jobs.find((candidate) => candidate.id === id);
      if (job?.status === "error" && job.retryable) runJobs([job]);
    },
    [jobs, runJobs],
  );

  const queuedCount = jobs.filter((job) => job.status === "queued").length;
  const doneCount = jobs.filter((job) => job.status === "done").length;
  const errorCount = jobs.filter((job) => job.status === "error").length;

  return (
    <div className="app-container">
      <header>
        <p className="eyebrow">LOCAL MEDIA TOOL</p>
        <h1>Put playback first.</h1>
        <p className="subtitle">
          Move the MP4/MOV <code>moov</code> atom to the front for faster
          streaming. Process several files at once with no uploads or
          re-encoding.
        </p>
      </header>

      <main>
        <section className="card" aria-label="Batch file selection">
          <label htmlFor="file-input" className="file-label">
            <span className="file-label-text">
              {jobs.length > 0
                ? `${jobs.length} file${jobs.length === 1 ? "" : "s"} selected`
                : "Choose MP4 or MOV files"}
            </span>
            <input
              id="file-input"
              type="file"
              accept=".mp4,.mov,video/mp4,video/quicktime"
              multiple
              disabled={batchRunning}
              onChange={handleFileChange}
            />
          </label>
          <p className="hint">
            Files stay in this browser. Parallel conversion uses more memory.
          </p>
        </section>

        {jobs.length > 0 && (
          <section className="card batch-summary" aria-label="Batch summary">
            <div>
              <strong>{jobs.length}</strong> files · {doneCount} ready
              {errorCount > 0 ? ` · ${errorCount} failed` : ""}
            </div>
            {queuedCount > 0 && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={batchRunning}
                onClick={handleConvert}
              >
                Convert {queuedCount} file{queuedCount === 1 ? "" : "s"}
              </button>
            )}
            {batchRunning && (
              <p className="batch-status" role="status" aria-live="polite">
                Converting files in parallel…
              </p>
            )}
          </section>
        )}

        {jobs.length > 0 && (
          <ol className="job-list" aria-label="Batch conversion results">
            {jobs.map((job) => {
              const progressPercent = Math.round(
                Math.min(1, Math.max(0, job.progress)) * 100,
              );
              const isChecking = job.status === "checking";
              const isLoading = job.status === "loading";
              const isProcessing = job.status === "processing";

              return (
                <li className={`job-card job-${job.status}`} key={job.id}>
                  <div className="job-header">
                    <div className="job-heading">
                      <h2 title={job.file.name}>{job.file.name}</h2>
                      <p>{formatSize(job.file.size)}</p>
                    </div>
                    <span className="job-status">{getStatusLabel(job)}</span>
                  </div>

                  {(isChecking || isLoading || isProcessing) && (
                    <div className="job-progress">
                      <div
                        className="progress-bar-container"
                        role="progressbar"
                        aria-label={`${getStatusLabel(job)}: ${job.file.name}`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        {...(isProcessing
                          ? { "aria-valuenow": progressPercent }
                          : {
                              "aria-valuetext": isChecking
                                ? "Checking file layout"
                                : "Loading FFmpeg core",
                            })}
                      >
                        <div
                          className={`progress-bar${isChecking || isLoading ? " progress-indeterminate" : ""}`}
                          style={
                            isProcessing
                              ? { width: `${progressPercent}%` }
                              : undefined
                          }
                        />
                      </div>
                      <p role="status" aria-live="polite">
                        {isChecking
                          ? "Checking file layout…"
                          : isLoading
                            ? "Loading FFmpeg…"
                            : `Converting… ${progressPercent}%`}
                      </p>
                    </div>
                  )}

                  {job.status === "error" && job.error && (
                    <div className="job-error" role="alert">
                      <p>{job.error}</p>
                      {job.retryable && (
                        <button
                          type="button"
                          className="btn btn-retry"
                          disabled={batchRunning}
                          onClick={() => handleRetry(job.id)}
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  )}

                  {job.status === "done" && job.output && (
                    <div className="job-output">
                      <video
                        className="output-preview"
                        controls
                        preload="metadata"
                        src={job.output.blobUrl}
                        aria-label={`Preview of ${job.output.filename}`}
                      >
                        Your browser does not support video playback.
                      </video>
                      <div className="job-output-footer">
                        <p>
                          {job.output.filename} · {formatSize(job.output.size)}
                        </p>
                        <a
                          className="btn btn-download"
                          href={job.output.blobUrl}
                          download={job.output.filename}
                        >
                          Download
                        </a>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </main>

      <footer>
        <p>
          All processing happens in your browser. <strong>No files are uploaded.</strong>{" "}
          Each file uses its own FFmpeg worker for parallel conversion.
        </p>
      </footer>
    </div>
  );
}

export default App;
