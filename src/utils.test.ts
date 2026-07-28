import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFFmpeg,
  disposeFFmpeg,
  getExtension,
  getMimeType,
  getOutputFilename,
  isFastStartOptimized,
  isSupportedFile,
  loadFFmpeg,
  moveMoovAtomToFront,
  processFastStartFile,
  validateInputFile,
} from "./utils.ts";
import type { FFmpeg } from "@ffmpeg/ffmpeg";

vi.mock("@ffmpeg/util", () => ({
  fetchFile: vi.fn().mockResolvedValue(new Uint8Array([0, 1, 2])),
  toBlobURL: vi.fn().mockResolvedValue("blob:mock-core-url"),
}));

vi.mock("@ffmpeg/ffmpeg", () => ({
  FFmpeg: vi.fn(function () {
    return {
      loaded: false,
      on: vi.fn(),
      off: vi.fn(),
      load: vi.fn().mockResolvedValue(true),
      writeFile: vi.fn().mockResolvedValue(true),
      exec: vi.fn().mockResolvedValue(0),
      readFile: vi.fn().mockResolvedValue(new Uint8Array([0, 1, 2, 3])),
      deleteFile: vi.fn().mockResolvedValue(true),
      terminate: vi.fn(),
    };
  }),
}));

function createMockFFmpeg(options?: {
  execReturn?: number;
  readFileReturn?: Uint8Array | string;
}): FFmpeg {
  return {
    loaded: true,
    on: vi.fn(),
    off: vi.fn(),
    writeFile: vi.fn().mockResolvedValue(true),
    exec: vi.fn().mockResolvedValue(options?.execReturn ?? 0),
    readFile: vi.fn().mockResolvedValue(
      options?.readFileReturn ?? new Uint8Array([0, 1, 2, 3]),
    ),
    deleteFile: vi.fn().mockResolvedValue(true),
    terminate: vi.fn(),
  } as unknown as FFmpeg;
}

function file(name: string, bytes = 100): File {
  return new File([new Uint8Array(bytes)], name);
}

function box(type: string, payload: number[] = []): Uint8Array {
  const bytes = new Uint8Array(8 + payload.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, bytes.length);
  bytes.set(
    Array.from(type, (character) => character.charCodeAt(0)),
    4,
  );
  bytes.set(payload, 8);
  return bytes;
}

function mediaFile(name: string, fastStart = false): File {
  const ftyp = box("ftyp", [0, 0, 0, 0]);
  const mdat = box("mdat", [1, 2, 3, 4]);
  const moov = box("moov", [5, 6, 7, 8]);
  const boxes = fastStart ? [ftyp, moov, mdat] : [ftyp, mdat, moov];
  const parts = boxes.map((bytes) => {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  });
  return new File(parts, name);
}

describe("filename and validation helpers", () => {
  it("extracts extensions while preserving case", () => {
    expect(getExtension("video.mp4")).toBe(".mp4");
    expect(getExtension("clip.MOV")).toBe(".MOV");
    expect(getExtension("README")).toBe("");
  });

  it("accepts MP4/MOV extensions case-insensitively", () => {
    expect(isSupportedFile(file("video.mp4"))).toBe(true);
    expect(isSupportedFile(file("clip.MOV"))).toBe(true);
    expect(isSupportedFile(file("video.avi"))).toBe(false);
  });

  it("rejects unsupported and empty input files", () => {
    expect(() => validateInputFile(file("video.avi"))).toThrow(/unsupported/i);
    expect(() => validateInputFile(new File([], "empty.mp4"))).toThrow(/empty/i);
    expect(() => validateInputFile(file("video.mp4"))).not.toThrow();
  });

  it("builds a friendly output filename", () => {
    expect(getOutputFilename("video.mp4")).toBe("video-faststart.mp4");
    expect(getOutputFilename("my.video.mp4")).toBe("my.video-faststart.mp4");
    expect(getOutputFilename("clip.MOV")).toBe("clip-faststart.MOV");
    expect(getOutputFilename("README")).toBe("README-faststart");
    expect(getOutputFilename(".mp4")).toBe("video-faststart.mp4");
  });

  it("maps supported extensions to output MIME types", () => {
    expect(getMimeType("video.mp4")).toBe("video/mp4");
    expect(getMimeType("clip.MOV")).toBe("video/quicktime");
    expect(getMimeType("file.avi")).toBe("application/octet-stream");
  });
});

describe("fast-start inspection", () => {
  it("detects moov before mdat", async () => {
    await expect(isFastStartOptimized(mediaFile("ready.mp4", true))).resolves.toBe(
      true,
    );
  });

  it("detects moov after mdat", async () => {
    await expect(isFastStartOptimized(mediaFile("needs-work.mp4"))).resolves.toBe(
      false,
    );
  });

  it("rejects malformed container layout", async () => {
    await expect(isFastStartOptimized(file("broken.mp4"))).rejects.toThrow(
      /moov and mdat/i,
    );
  });
});

describe("FFmpeg lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates an FFmpeg instance", () => {
    const ffmpeg = createFFmpeg();
    expect(ffmpeg).toBeDefined();
    expect(typeof ffmpeg.load).toBe("function");
  });

  it("disposes safely, including null and already-stopped workers", () => {
    expect(() => disposeFFmpeg(null)).not.toThrow();

    const terminate = vi.fn(() => {
      throw new Error("already terminated");
    });
    expect(() => disposeFFmpeg({ terminate } as unknown as FFmpeg)).not.toThrow();
  });

  it("terminates a live worker", () => {
    const terminate = vi.fn();
    disposeFFmpeg({ terminate } as unknown as FFmpeg);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it("loads the pinned core once per instance", async () => {
    const load = vi.fn().mockResolvedValue(true);
    const ffmpeg = { loaded: false, load } as unknown as FFmpeg;

    await Promise.all([loadFFmpeg(ffmpeg), loadFFmpeg(ffmpeg)]);

    expect(load).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledWith({
      coreURL: "blob:mock-core-url",
      wasmURL: "blob:mock-core-url",
    });
  });

  it("skips loading when the worker is already loaded", async () => {
    const load = vi.fn();
    await loadFFmpeg({ loaded: true, load } as unknown as FFmpeg);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("processFastStartFile", () => {
  it("owns and disposes a worker for an independent batch job", async () => {
    const onProgress = vi.fn();
    const result = await processFastStartFile(mediaFile("batch.mp4"), {
      onProgress,
    });

    expect(result.filename).toBe("batch-faststart.mp4");
    expect(result.blob.type).toBe("video/mp4");
    expect(onProgress).toHaveBeenNthCalledWith(1, {
      phase: "checking",
      progress: null,
    });
    expect(onProgress).toHaveBeenNthCalledWith(2, {
      phase: "loading",
      progress: null,
    });
    expect(onProgress).toHaveBeenNthCalledWith(3, {
      phase: "processing",
      progress: 0,
    });
  });
});

describe("moveMoovAtomToFront", () => {
  it("rejects unsupported or empty files before using FFmpeg", async () => {
    const ffmpeg = createMockFFmpeg();

    await expect(moveMoovAtomToFront(ffmpeg, file("video.avi"))).rejects.toThrow(
      /unsupported/i,
    );
    await expect(
      moveMoovAtomToFront(ffmpeg, new File([], "empty.mp4")),
    ).rejects.toThrow(/empty/i);
    expect(ffmpeg.writeFile).not.toHaveBeenCalled();
  });

  it("rejects an already fast-start file before starting FFmpeg", async () => {
    const ffmpeg = createMockFFmpeg();

    await expect(
      moveMoovAtomToFront(ffmpeg, mediaFile("already.mp4", true)),
    ).rejects.toThrow(/already fast-start optimized/i);
    expect(ffmpeg.writeFile).not.toHaveBeenCalled();
    expect(ffmpeg.exec).not.toHaveBeenCalled();
  });

  it("uses safe internal paths and the stream-copy faststart command", async () => {
    const ffmpeg = createMockFFmpeg();
    const input = mediaFile("folder/clip.MP4");

    const result = await moveMoovAtomToFront(ffmpeg, input);
    const writePath = (ffmpeg.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const execArgs = (ffmpeg.exec as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[];
    const outputPath = execArgs[execArgs.length - 1];

    expect(writePath).toMatch(/^__faststart_input_\d+\.mp4$/);
    expect(outputPath).toMatch(/^__faststart_output_\d+\.mp4$/);
    expect(execArgs).toEqual([
      "-i",
      writePath,
      "-map",
      "0",
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      "-y",
      outputPath,
    ]);
    expect(result.filename).toBe("folder/clip-faststart.MP4");
    expect(result.mimeType).toBe("video/mp4");
    expect(result.blob.type).toBe("video/mp4");
    expect(result.blob.size).toBe(4);

    expect(ffmpeg.deleteFile).toHaveBeenCalledWith(writePath);
    expect(ffmpeg.deleteFile).toHaveBeenCalledWith(outputPath);
  });

  it("preserves MOV output naming and MIME type", async () => {
    const ffmpeg = createMockFFmpeg();
    const result = await moveMoovAtomToFront(ffmpeg, mediaFile("clip.MOV"));

    expect(result.filename).toBe("clip-faststart.MOV");
    expect(result.mimeType).toBe("video/quicktime");
  });

  it("throws on a non-zero FFmpeg exit code and still cleans up", async () => {
    const ffmpeg = createMockFFmpeg({ execReturn: 1 });
    const input = mediaFile("video.mp4");

    await expect(moveMoovAtomToFront(ffmpeg, input)).rejects.toThrow(
      "FFmpeg exited with code 1",
    );

    const writePath = (ffmpeg.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const outputPath = (ffmpeg.exec as ReturnType<typeof vi.fn>).mock.calls[0][0].at(-1);
    expect(ffmpeg.deleteFile).toHaveBeenCalledWith(writePath);
    expect(ffmpeg.deleteFile).toHaveBeenCalledWith(outputPath);
  });

  it("rejects a non-binary or empty output", async () => {
    const textOutput = createMockFFmpeg({ readFileReturn: "not binary" });
    await expect(
      moveMoovAtomToFront(textOutput, mediaFile("video.mp4")),
    ).rejects.toThrow(/text instead/i);

    const emptyOutput = createMockFFmpeg({ readFileReturn: new Uint8Array() });
    await expect(
      moveMoovAtomToFront(emptyOutput, mediaFile("video.mp4")),
    ).rejects.toThrow(/empty output/i);
  });

  it("registers and removes log/progress listeners and forwards callbacks", async () => {
    const ffmpeg = createMockFFmpeg();
    const onProgress = vi.fn();
    const onLog = vi.fn();

    await moveMoovAtomToFront(ffmpeg, mediaFile("video.mp4"), {
      onProgress,
      onLog,
    });

    const onCalls = (ffmpeg.on as ReturnType<typeof vi.fn>).mock.calls;
    const progressHandler = onCalls.find(([event]) => event === "progress")?.[1] as
      | ((event: { progress: number }) => void)
      | undefined;
    const logHandler = onCalls.find(([event]) => event === "log")?.[1] as
      | ((event: { message: string }) => void)
      | undefined;

    progressHandler?.({ progress: 2 });
    logHandler?.({ message: "done" });
    expect(onProgress).toHaveBeenCalledWith(1);
    expect(onLog).toHaveBeenCalledWith("done");
    expect(ffmpeg.off).toHaveBeenCalledWith("progress", progressHandler);
    expect(ffmpeg.off).toHaveBeenCalledWith("log", logHandler);
  });

  it("serializes concurrent jobs sharing one FFmpeg instance", async () => {
    let active = 0;
    let maximumActive = 0;
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const firstReleasePromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const ffmpeg = createMockFFmpeg();
    (ffmpeg.exec as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (active === 1) firstStarted();
      await firstReleasePromise;
      active -= 1;
      return 0;
    });

    const first = moveMoovAtomToFront(ffmpeg, mediaFile("first.mp4"));
    await firstStartedPromise;
    const second = moveMoovAtomToFront(ffmpeg, mediaFile("second.mp4"));

    await Promise.resolve();
    expect(ffmpeg.exec).toHaveBeenCalledOnce();
    releaseFirst();
    await Promise.all([first, second]);

    expect(ffmpeg.exec).toHaveBeenCalledTimes(2);
    expect(maximumActive).toBe(1);
  });
});
