# MP4/MOV Fast-Start Utility

A browser-only batch tool that makes MP4 and MOV files streamable by moving the **moov atom** to the front of the file — using `ffmpeg.wasm` with no backend, no uploads, and no re-encoding.

**Your files never leave your device.** All processing happens locally in the browser via WebAssembly.

---

## How it works

1. Select one or more `.mp4` or `.mov` files.
2. Each file gets its own FFmpeg worker and is remuxed in parallel with `-movflags +faststart` using stream copy (`-c copy`).
3. Preview and download each optimized file individually.

## Usage

### Quick start

```bash
npm install
npm run dev
```

Open the URL shown in the terminal (default `http://localhost:5173`). Select multiple files and click **Convert**.

### Production build

```bash
npm run build
npm run preview
```

### Tests

```bash
npm test
```

---

## Project structure

| Path | Purpose |
|---|---|
| `src/utils.ts` | FFmpeg lifecycle, file validation, naming helpers, single-file and worker-owned batch APIs — no React imports |
| `src/App.tsx` | Accessible parallel batch workflow with per-file results |
| `src/App.css` | App-specific restrained responsive styles |
| `src/index.css` | Global resets, CSS custom properties (light/dark) |
| `src/utils.test.ts` | Unit tests (Vitest) |

## API (`src/utils.ts`)

### Validation & helpers

```ts
isSupportedFile(file: File): boolean
validateInputFile(file: File): void
getExtension(filename: string): string
getOutputFilename(filename: string): string
getMimeType(filename: string): string
```

### FFmpeg lifecycle

```ts
createFFmpeg(): FFmpeg
loadFFmpeg(ffmpeg: FFmpeg): Promise<void>
disposeFFmpeg(ffmpeg: FFmpeg | null): void
```

### Processing

```ts
moveMoovAtomToFront(
  ffmpeg: FFmpeg,
  file: File,
  options?: {
    onProgress?: (progress: number) => void;
    onLog?: (msg: string) => void;
  }
): Promise<{ blob: Blob; filename: string; mimeType: string }>

processFastStartFile(
  file: File,
  options?: {
    onProgress?: (event: {
      phase: "checking" | "loading" | "processing";
      progress: number | null;
    }) => void;
    onLog?: (msg: string) => void;
  }
): Promise<{ blob: Blob; filename: string; mimeType: string }>
```

---

## Technical details

### FFmpeg version

- **@ffmpeg/ffmpeg**: `0.12.15` (exact version in `package.json`)
- **@ffmpeg/util**: `0.12.2` (exact version in `package.json`)
- **@ffmpeg/core**: `0.12.10` — single-thread ESM build loaded from jsDelivr CDN via `toBlobURL`
- No multithread / `SharedArrayBuffer` requirements.
- `ffmpeg-core.js` and `ffmpeg-core.wasm` are fetched as blob URLs to avoid cross-origin worker issues.
- The first processing run requires network access to `cdn.jsdelivr.net`; self-host the matching core assets if a deployment must work offline or under a strict CSP.

### Fast-start

Before downloading FFmpeg or starting a worker, the utility scans the top-level MP4/MOV boxes. If `moov` already appears before `mdat`, it rejects the file with an “already fast-start optimized” error and performs no conversion.

The FFmpeg command used:

```
-i <input> -map 0 -c copy -movflags +faststart -y <output>
```

- `-map 0`: include all streams from the first input.
- `-c copy`: stream copy (no re-encode, fast and lossless).
- `-movflags +faststart`: relocate the moov atom (index) to the beginning of the file.
- `-y`: overwrite output.

Output preserves the input extension (`.mp4` → `.mp4`, `.mov` → `.mov`).

### Batch processing

The UI runs queued files in parallel. Each file owns a separate FFmpeg worker, which prevents jobs from sharing virtual filesystem paths and allows independent progress, errors, retries, previews, and download links. Parallel processing uses substantially more memory than sequential processing.

### Privacy

**No files are uploaded.** The entire pipeline runs inside your browser:
1. File is read into memory.
2. Written to the FFmpeg virtual filesystem (MEMFS).
3. Processed by the WebAssembly build of FFmpeg.
4. Result is read back as a Blob and offered for download.
5. Virtual filesystem contents are deleted after processing.

### Memory

The single-thread ffmpeg-core is approximately **~32 MB** downloaded. Processing a large file requires enough RAM to hold:
- The original file
- The output file (similar size to input with stream copy)
- FFmpeg working memory

Typical single-file memory usage is roughly **2.5× – 3× the input file size**. Batch conversion multiplies worker/core overhead and should be limited to file sets that fit comfortably in browser memory.

### Limitations

- **Large files** may exceed available memory. The single-thread WASM build has no `SharedArrayBuffer` and cannot use `--enable-threads`.
- **Progress** is approximate and can be indeterminate while the FFmpeg core downloads.
- **Only MP4 and MOV** files are accepted. Other container formats (WebM, AVI, MKV) are not supported.
- Files that already have `moov` before `mdat` are rejected instead of being remuxed again.
- Fast-start output is created only after the browser finishes processing; progressive network playback still requires a server that supports byte-range requests.
- **No transcoding** — this is a fast-start remux only. For format conversion, use a full media tool.

---

## License

MIT
