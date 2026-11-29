import ffmpeg from "fluent-ffmpeg";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import { PassThrough, Readable } from "stream";
import { ProcessingError } from "../errors";

// Set binary path if available
if (ffmpegInstaller && ffmpegInstaller.path) {
  ffmpeg.setFfmpegPath(ffmpegInstaller.path);
}

export function convertToMp3Stream(inputStream: Readable, bitrate = 192): Readable {
  const passThrough = new PassThrough();
  const failStream = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (!passThrough.destroyed) {
      passThrough.destroy(err instanceof Error && err.name === "AppError" ? err : new ProcessingError(`FFmpeg conversion failed: ${msg}`));
    }
  };

  inputStream.on("error", failStream);

  try {
    ffmpeg(inputStream)
      .format("mp3")
      .audioCodec("libmp3lame")
      .audioBitrate(bitrate)
      .on("start", (commandLine) => {
        if (process.env.NODE_ENV === "development") {
          console.log("[FFmpeg] Spawned command:", commandLine);
        }
      })
      .on("error", (err) => {
        console.error("[FFmpeg] Transcoding error:", err.message);
        failStream(err);
      })
      .pipe(passThrough, { end: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    passThrough.destroy(new ProcessingError(`Failed to initialize FFmpeg pipeline: ${msg}`));
  }

  return passThrough;
}

/**
 * Waits until a Node.js Readable stream either buffers its first chunk / reaches end,
 * or emits an error, so route handlers can return a proper HTTP error before streaming starts.
 */
export function waitForStreamStart(stream: Readable): Promise<void> {
  if (stream.destroyed) {
    return Promise.reject(new ProcessingError("Media stream was closed before starting."));
  }
  if (stream.readableLength > 0 || stream.readableEnded) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener("readable", onReady);
      stream.removeListener("end", onReady);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
    };

    const onReady = () => {
      cleanup();
      resolve();
    };

    const onError = (err: unknown) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      reject(new ProcessingError("Media stream closed unexpectedly before delivering data."));
    };

    stream.once("readable", onReady);
    stream.once("end", onReady);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

/**
 * Converts a Node.js Readable stream into a modern WHATWG / Web ReadableStream
 * compatible with Next.js Response streaming.
 */
export function nodeToWebStream(nodeStream: Readable): ReadableStream<Uint8Array> {
  let settled = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: Buffer | Uint8Array) => {
        if (settled) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
        } catch {
          settled = true;
        }
      });

      nodeStream.on("end", () => {
        if (settled) return;
        settled = true;
        try {
          controller.close();
        } catch {
          // Stream already closed or cancelled
        }
      });

      nodeStream.on("error", (err) => {
        if (settled) return;
        settled = true;
        try {
          controller.error(err);
        } catch {
          // Stream already closed or cancelled
        }
      });
    },
    cancel() {
      settled = true;
      if (typeof (nodeStream as unknown as { destroy?: () => void }).destroy === "function") {
        (nodeStream as unknown as { destroy: () => void }).destroy();
      }
    },
  });
}

