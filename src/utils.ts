/**
 * Browser-only FFmpeg utilities for MP4/MOV fast-start processing.
 * No React imports — reusable outside React components.
 *
 * The fast-start operation relocates the MP4/MOV `moov` atom. It does not
 * transcode the media streams or rewrite arbitrary metadata tags.
 */

import { FFmpeg } from "@ffmpeg/ffmpeg";
import { fetchFile, toBlobURL } from "@ffmpeg/util";
import type { LogEvent, ProgressEvent } from "@ffmpeg/ffmpeg";

const CORE_VERSION = "0.12.10";
const CORE_BASE =
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm` as const;
const VALID_EXTENSIONS = new Set([".mp4", ".mov"]);

let nextJobId = 0;
const pendingLoads = new WeakMap<FFmpeg, Promise<void>>();
const processingQueues = new WeakMap<FFmpeg, Promise<unknown>>();

export interface MoveMoovResult {
  /** The processed file as a Blob (ready for download or preview). */
  blob: Blob;
  /** Recommended output filename (same extension as the input). */
  filename: string;
  /** MIME type for the output Blob. */
  mimeType: string;
}

export interface MoveMoovOptions {
  /** Called with an approximate progress ratio (0..1). */
  onProgress?: (progress: number) => void;
  /** Called with log messages from the FFmpeg process. */
  onLog?: (message: string) => void;
}

export type ProcessFastStartPhase = "checking" | "loading" | "processing";

export interface ProcessFastStartProgress {
  phase: ProcessFastStartPhase;
  /** Null while the FFmpeg core is downloading. */
  progress: number | null;
}

export interface ProcessFastStartOptions {
  onProgress?: (progress: ProcessFastStartProgress) => void;
  onLog?: (message: string) => void;
}

/** Extract an extension, including the dot, preserving its original case. */
export function getExtension(filename: string): string {
  const index = filename.lastIndexOf(".");
  return index === -1 ? "" : filename.slice(index);
}

/** Return true when the filename uses one of the supported containers. */
export function isSupportedFile(file: File): boolean {
  return VALID_EXTENSIONS.has(getExtension(file.name).toLowerCase());
}

/** Validate the browser input before downloading the FFmpeg core. */
export function validateInputFile(file: File): void {
  if (!isSupportedFile(file)) {
    throw new Error(
      `Unsupported file type "${getExtension(file.name)}". Only .mp4 and .mov are supported.`,
    );
  }

  if (file.size === 0) {
    throw new Error("The selected file is empty.");
  }
}

/** Generate the user-facing output filename for a fast-start remux. */
export function getOutputFilename(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex === -1) return `${filename}-faststart`;

  const base = dotIndex > 0 ? filename.slice(0, dotIndex) : "video";
  return `${base}-faststart${filename.slice(dotIndex)}`;
}

/** Return a useful MIME type for a supported filename. */
export function getMimeType(filename: string): string {
  const extension = getExtension(filename).toLowerCase();
  if (extension === ".mp4") return "video/mp4";
  if (extension === ".mov") return "video/quicktime";
  return "application/octet-stream";
}

interface Mp4BoxHeader {
  type: string;
  size: number;
}

async function readMp4BoxHeader(
  file: File,
  offset: number,
): Promise<Mp4BoxHeader> {
  const header = new Uint8Array(
    await file.slice(offset, Math.min(offset + 16, file.size)).arrayBuffer(),
  );
  if (header.byteLength < 8) {
    throw new Error("The file has an incomplete MP4/MOV box header.");
  }

  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const size32 = view.getUint32(0);
  const type = String.fromCharCode(
    header[4],
    header[5],
    header[6],
    header[7],
  );
  let size = size32;
  let headerSize = 8;

  if (size32 === 1) {
    if (header.byteLength < 16) {
      throw new Error("The file has an incomplete extended MP4/MOV box header.");
    }
    const extendedSize = view.getBigUint64(8);
    if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("The MP4/MOV box is too large to inspect in this browser.");
    }
    size = Number(extendedSize);
    headerSize = 16;
  } else if (size32 === 0) {
    size = file.size - offset;
  }

  if (size < headerSize || size > file.size - offset) {
    throw new Error("The file contains an invalid MP4/MOV box size.");
  }

  return { type, size };
}

async function inspectFastStart(file: File): Promise<boolean> {
  let offset = 0;
  let moovOffset = -1;
  let mdatOffset = -1;

  while (offset < file.size) {
    const box = await readMp4BoxHeader(file, offset);
    if (box.type === "moov" && moovOffset === -1) moovOffset = offset;
    if (box.type === "mdat" && mdatOffset === -1) mdatOffset = offset;

    if (moovOffset !== -1 && mdatOffset !== -1) {
      return moovOffset < mdatOffset;
    }
    offset += box.size;
  }

  throw new Error(
    "Could not find both moov and mdat boxes. The file may not be a valid MP4/MOV.",
  );
}

/** Return true when the file already has its moov atom before mdat. */
export async function isFastStartOptimized(file: File): Promise<boolean> {
  validateInputFile(file);
  return inspectFastStart(file);
}

async function ensureNeedsFastStart(file: File): Promise<void> {
  validateInputFile(file);
  if (await inspectFastStart(file)) {
    throw new Error(
      `"${file.name}" is already fast-start optimized. No conversion was performed.`,
    );
  }
}

/** Create a fresh FFmpeg instance. */
export function createFFmpeg(): FFmpeg {
  return new FFmpeg();
}

function revokeBlobURL(url: string | undefined): void {
  if (
    url?.startsWith("blob:") &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    URL.revokeObjectURL(url);
  }
}

/**
 * Load a pinned, single-threaded ffmpeg-core build. Concurrent calls for the
 * same instance share one load promise.
 */
export function loadFFmpeg(ffmpeg: FFmpeg): Promise<void> {
  if (ffmpeg.loaded) return Promise.resolve();

  const pending = pendingLoads.get(ffmpeg);
  if (pending) return pending;

  const loadPromise = (async () => {
    let coreURL: string | undefined;
    let wasmURL: string | undefined;

    try {
      coreURL = await toBlobURL(
        `${CORE_BASE}/ffmpeg-core.js`,
        "text/javascript",
      );
      wasmURL = await toBlobURL(
        `${CORE_BASE}/ffmpeg-core.wasm`,
        "application/wasm",
      );
      await ffmpeg.load({ coreURL, wasmURL });
    } finally {
      // The worker has loaded both resources by the time load() resolves.
      // Revoke blob URLs on success and on partial-load failure.
      revokeBlobURL(coreURL);
      revokeBlobURL(wasmURL);
    }
  })();

  pendingLoads.set(ffmpeg, loadPromise);
  const clearPending = () => {
    if (pendingLoads.get(ffmpeg) === loadPromise) {
      pendingLoads.delete(ffmpeg);
    }
  };
  void loadPromise.then(clearPending, clearPending);
  return loadPromise;
}

/** Terminate an FFmpeg worker and release its associated lifecycle state. */
export function disposeFFmpeg(ffmpeg: FFmpeg | null): void {
  if (!ffmpeg) return;

  pendingLoads.delete(ffmpeg);
  processingQueues.delete(ffmpeg);

  try {
    ffmpeg.terminate();
  } catch {
    // The worker may already have been terminated.
  }
}

function createTempPaths(filename: string): {
  inputPath: string;
  outputPath: string;
} {
  const extension = getExtension(filename).toLowerCase();
  const jobId = ++nextJobId;
  return {
    // Never use the user-provided filename as a virtual filesystem path.
    inputPath: `__faststart_input_${jobId}${extension}`,
    outputPath: `__faststart_output_${jobId}${extension}`,
  };
}

/** Serialize operations that share one FFmpeg worker. */
async function runSerialized<T>(
  ffmpeg: FFmpeg,
  task: () => Promise<T>,
): Promise<T> {
  const previous = processingQueues.get(ffmpeg) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  processingQueues.set(ffmpeg, current);

  try {
    return await current;
  } finally {
    if (processingQueues.get(ffmpeg) === current) {
      processingQueues.delete(ffmpeg);
    }
  }
}

/**
 * Remux an MP4/MOV with `-movflags +faststart` and stream copy.
 * The output container matches the input extension and no re-encoding occurs.
 */
async function moveMoovAtomToFrontImpl(
  ffmpeg: FFmpeg,
  file: File,
  options?: MoveMoovOptions,
): Promise<MoveMoovResult> {
  return runSerialized(ffmpeg, async () => {
    const { inputPath, outputPath } = createTempPaths(file.name);
    const outputFilename = getOutputFilename(file.name);
    const mimeType = getMimeType(file.name);
    const { onProgress, onLog } = options ?? {};

    const logHandler = (event: LogEvent) => onLog?.(event.message);
    const progressHandler = (event: ProgressEvent) => {
      const progress = Math.min(1, Math.max(0, event.progress));
      onProgress?.(progress);
    };

    ffmpeg.on("log", logHandler);
    ffmpeg.on("progress", progressHandler);

    try {
      await ffmpeg.writeFile(inputPath, await fetchFile(file));

      const exitCode = await ffmpeg.exec([
        "-i",
        inputPath,
        "-map",
        "0",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-y",
        outputPath,
      ]);

      if (exitCode !== 0) {
        throw new Error(
          `FFmpeg exited with code ${exitCode}. The input file may be invalid or corrupt.`,
        );
      }

      const outputData = await ffmpeg.readFile(outputPath);
      if (typeof outputData === "string") {
        throw new Error("FFmpeg returned text instead of a video file.");
      }
      if (outputData.byteLength === 0) {
        throw new Error("FFmpeg produced an empty output file.");
      }

      const blob = new Blob([new Uint8Array(outputData)], { type: mimeType });
      return { blob, filename: outputFilename, mimeType };
    } finally {
      try {
        await ffmpeg.deleteFile(inputPath);
      } catch {
        // The input may not have been written or the worker may have stopped.
      }
      try {
        await ffmpeg.deleteFile(outputPath);
      } catch {
        // The output may not have been created or the worker may have stopped.
      }

      ffmpeg.off("log", logHandler);
      ffmpeg.off("progress", progressHandler);
    }
  });
}

/** Remux a file only when its moov atom still needs to be moved. */
export async function moveMoovAtomToFront(
  ffmpeg: FFmpeg,
  file: File,
  options?: MoveMoovOptions,
): Promise<MoveMoovResult> {
  await ensureNeedsFastStart(file);
  return moveMoovAtomToFrontImpl(ffmpeg, file, options);
}

/**
 * Process one file with an FFmpeg worker owned by this call. This is the
 * preferred API for batch work: each invocation gets its own worker, so
 * callers can safely run several files in parallel.
 */
export async function processFastStartFile(
  file: File,
  options?: ProcessFastStartOptions,
): Promise<MoveMoovResult> {
  options?.onProgress?.({ phase: "checking", progress: null });
  await ensureNeedsFastStart(file);

  const ffmpeg = createFFmpeg();

  try {
    options?.onProgress?.({ phase: "loading", progress: null });
    await loadFFmpeg(ffmpeg);
    options?.onProgress?.({ phase: "processing", progress: 0 });

    return await moveMoovAtomToFrontImpl(ffmpeg, file, {
      onProgress: (progress) =>
        options?.onProgress?.({ phase: "processing", progress }),
      onLog: options?.onLog,
    });
  } finally {
    disposeFFmpeg(ffmpeg);
  }
}
