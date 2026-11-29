import { Ytdl, YtdlError, type VideoInfo } from "@distube/ytdl-core";
import { MediaFormat, MediaMetadata } from "../../types/media";
import { AppError, MediaNotFoundError, ProcessingError, RateLimitError } from "../errors";

type YtdlFetch = NonNullable<ConstructorParameters<typeof Ytdl>[0]>["fetch"];

let cachedYtdlKey: string | null = null;
let cachedYtdlInstance: Ytdl | null = null;

function createProxyFetch(proxyUrl: string): YtdlFetch {
  // Dynamically load undici so proxy support only activates when YOUTUBE_PROXY_URL is configured
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ProxyAgent, fetch: undiciFetch } = require("undici") as typeof import("undici");
  const dispatcher = new ProxyAgent(proxyUrl);

  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const target = input instanceof Request ? input.url : input;
    return undiciFetch(target, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher,
    }) as unknown as Promise<Response>;
  }) as YtdlFetch;
}

export function getYtdlClient(): Ytdl {
  const cookie = process.env.YOUTUBE_COOKIE?.trim() || undefined;
  const proxyUrl = process.env.YOUTUBE_PROXY_URL?.trim() || undefined;
  const key = `${cookie ?? ""}|${proxyUrl ?? ""}`;

  if (cachedYtdlInstance && cachedYtdlKey === key) {
    return cachedYtdlInstance;
  }

  const options: ConstructorParameters<typeof Ytdl>[0] = {};
  if (cookie) {
    (options as { cookie?: string }).cookie = cookie;
  }
  if (proxyUrl) {
    (options as { fetch?: YtdlFetch }).fetch = createProxyFetch(proxyUrl);
  }

  cachedYtdlInstance = new Ytdl(options);
  cachedYtdlKey = key;
  return cachedYtdlInstance;
}

export function mapYoutubeError(err: unknown): AppError {
  if (err instanceof AppError) {
    return err;
  }

  if (YtdlError.is(err)) {
    const attemptSummary = err.attempts
      ?.map((a) => `${a.client}(${a.step}:${a.code})`)
      .join(", ");
    console.error(`[YouTube] YtdlError ${err.code}: ${err.message}${attemptSummary ? ` [attempts: ${attemptSummary}]` : ""}`);

    switch (err.code) {
      case "BOT_CHECK":
        return new AppError(
          err.message,
          503,
          "YOUTUBE_BOT_CHECK",
          "YouTube blocked this server IP with a bot check (common on cloud/Vercel hosts). Configure YOUTUBE_COOKIE or YOUTUBE_PROXY_URL in your deployment environment variables, or try again later."
        );
      case "RATE_LIMITED":
        return new RateLimitError(
          err.message,
          "YouTube temporarily rate-limited requests from this server. Please try again shortly or configure YOUTUBE_PROXY_URL."
        );
      case "AGE_RESTRICTED":
        return new MediaNotFoundError(
          err.message,
          "This YouTube video is age-restricted and requires an authenticated YOUTUBE_COOKIE on the server."
        );
      case "PRIVATE":
      case "MEMBERS_ONLY":
      case "PREMIUM_ONLY":
        return new MediaNotFoundError(
          err.message,
          "This YouTube video is private, members-only, or requires YouTube Premium."
        );
      case "NOT_FOUND":
      case "NOT_STARTED":
        return new MediaNotFoundError(
          err.message,
          "The requested YouTube video does not exist, was removed, or has not started yet."
        );
      case "REGION_BLOCKED":
        return new MediaNotFoundError(
          err.message,
          "This YouTube video is blocked in the server's region."
        );
      case "AUTH_FAILED":
        return new AppError(
          err.message,
          503,
          "YOUTUBE_AUTH_FAILED",
          "The configured YOUTUBE_COOKIE was rejected or expired. Please refresh your YouTube cookies."
        );
      default:
        return new ProcessingError(
          `Failed to process YouTube video (${err.code}): ${err.message}`,
          "Could not retrieve media streams from YouTube. Please check the link and try again."
        );
    }
  }

  const msg = err instanceof Error ? err.message : String(err);
  console.error("[YouTube] Unexpected error:", msg);

  if (msg.includes("not a bot") || msg.includes("BOT_CHECK")) {
    return new AppError(
      msg,
      503,
      "YOUTUBE_BOT_CHECK",
      "YouTube blocked this server IP with a bot check. Configure YOUTUBE_COOKIE or YOUTUBE_PROXY_URL on the server."
    );
  }
  if (msg.includes("private")) {
    return new MediaNotFoundError(
      "This YouTube video is private or age-restricted.",
      "This video cannot be accessed because it is private, age-restricted, or removed."
    );
  }
  if (msg.includes("Video unavailable") || msg.includes("not found")) {
    return new MediaNotFoundError(
      "YouTube video not found.",
      "The requested YouTube video does not exist or has been removed."
    );
  }

  return new ProcessingError(
    `Failed to analyze YouTube video: ${msg}`,
    "Could not retrieve media details from YouTube. Please check the link and try again."
  );
}

function formatDuration(seconds: number): string {
  if (isNaN(seconds) || seconds <= 0) return "0:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hours}:${remMins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function formatBytes(bytes?: number): string | undefined {
  if (!bytes || isNaN(bytes) || bytes <= 0) return undefined;
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(1)} ${units[idx]}`;
}

export async function analyzeYoutubeVideoWithInfo(
  normalizedUrl: string,
  videoId: string
): Promise<{ metadata: MediaMetadata; info: VideoInfo }> {
  let info: VideoInfo;

  try {
    info = await getYtdlClient().getInfo(normalizedUrl);
  } catch (err: unknown) {
    throw mapYoutubeError(err);
  }

  const details = info.videoDetails;
  const rawFormats = info.formats || [];

  // Pick highest resolution thumbnail
  const thumbs = details.thumbnails || [];
  const bestThumbnail =
    thumbs.length > 0
      ? thumbs[thumbs.length - 1].url
      : `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;

  const durationSec =
    typeof details.lengthSeconds === "number"
      ? details.lengthSeconds
      : parseInt(String(details.lengthSeconds || "0"), 10);

  // Group and deduct genuine available resolutions
  const formatList: MediaFormat[] = [];
  const seenResolutions = new Set<string>();

  // 1. Process progressive formats (Video + Audio combined)
  const progressiveFormats = rawFormats.filter((f) => f.hasVideo && f.hasAudio && f.container === "mp4");
  for (const f of progressiveFormats) {
    const res = f.qualityLabel || `${f.height}p`;
    const key = `prog-${res}`;
    if (!seenResolutions.has(key)) {
      seenResolutions.add(key);
      const size = f.contentLength
        ? Number(f.contentLength)
        : f.bitrate && durationSec
          ? Math.round((f.bitrate * durationSec) / 8)
          : undefined;

      formatList.push({
        formatId: String(f.itag),
        container: "mp4",
        resolution: res,
        category: "video_audio",
        hasVideo: true,
        hasAudio: true,
        isMuxed: true,
        filesize: size,
        filesizeFormatted: formatBytes(size),
        fps: f.fps,
        label: `${res} (MP4 Video + Audio)`,
        qualityLabel: f.qualityLabel,
        videoCodec: f.videoCodec,
        audioCodec: f.audioCodec,
      });
    }
  }

  // 2. Process high-definition video streams (Adaptive formats: 1080p, 1440p, 2160p, 720p, 480p)
  const videoOnlyFormats = rawFormats.filter((f) => f.hasVideo && !f.hasAudio && (f.container === "mp4" || f.container === "webm"));
  // Sort descending by height
  videoOnlyFormats.sort((a, b) => (b.height || 0) - (a.height || 0));

  for (const f of videoOnlyFormats) {
    const res = f.qualityLabel || `${f.height}p`;
    const key = `adaptive-${res}-${f.container}`;
    if (!seenResolutions.has(key) && f.height && f.height >= 144) {
      seenResolutions.add(key);
      const size = f.contentLength
        ? Number(f.contentLength)
        : f.bitrate && durationSec
          ? Math.round((f.bitrate * durationSec) / 8)
          : undefined;

      formatList.push({
        formatId: String(f.itag),
        container: f.container as "mp4" | "webm",
        resolution: res,
        category: "video_only",
        hasVideo: true,
        hasAudio: false,
        isMuxed: false,
        filesize: size,
        filesizeFormatted: formatBytes(size),
        fps: f.fps,
        label: `${res} (Video Only - ${f.container.toUpperCase()})`,
        qualityLabel: f.qualityLabel,
        videoCodec: f.videoCodec,
      });
    }
  }

  // 3. Process Audio Only formats
  const audioFormats = rawFormats.filter((f) => !f.hasVideo && f.hasAudio);
  audioFormats.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0));

  // Add primary converted MP3 option
  const bestAudio = audioFormats[0];
  const estMp3Size = durationSec > 0 ? Math.round((192000 * durationSec) / 8) : undefined;
  formatList.push({
    formatId: "audio-mp3",
    container: "mp3",
    resolution: "Audio Only",
    category: "audio_only",
    hasVideo: false,
    hasAudio: true,
    isMuxed: false,
    filesize: estMp3Size,
    filesizeFormatted: formatBytes(estMp3Size),
    audioBitrate: 192,
    label: "MP3 Audio (192 kbps Converted)",
  });

  // Add native audio streams (e.g. M4A / AAC)
  for (const f of audioFormats) {
    if (f.container === "mp4" || f.container === "m4a") {
      const size = f.contentLength ? Number(f.contentLength) : undefined;
      formatList.push({
        formatId: String(f.itag),
        container: "m4a",
        resolution: "Audio Only",
        category: "audio_only",
        hasVideo: false,
        hasAudio: true,
        isMuxed: false,
        filesize: size,
        filesizeFormatted: formatBytes(size),
        audioBitrate: f.audioBitrate,
        label: `M4A Audio (${f.audioBitrate || 128} kbps Native)`,
        audioCodec: f.audioCodec,
      });
      break; // Keep the best native m4a
    }
  }

  const metadata: MediaMetadata = {
    id: videoId,
    platform: "youtube",
    originalUrl: normalizedUrl,
    title: details.title || "Untitled Video",
    thumbnail: bestThumbnail,
    author: details.author?.name || "YouTube Creator",
    duration: durationSec,
    durationFormatted: formatDuration(durationSec),
    formats: formatList,
    publishedAt: details.publishDate,
  };

  return { metadata, info };
}

export async function analyzeYoutubeVideo(normalizedUrl: string, videoId: string): Promise<MediaMetadata> {
  const { metadata } = await analyzeYoutubeVideoWithInfo(normalizedUrl, videoId);
  return metadata;
}

export function getYoutubeDownloadStream(
  urlOrInfo: string | VideoInfo,
  itagOrSpecial: string
) {
  const client = getYtdlClient();

  if (itagOrSpecial === "audio-mp3") {
    // Request highest audio quality stream for conversion
    return client.download(urlOrInfo, {
      quality: "highestaudio",
      filter: (f) => !f.hasVideo && f.hasAudio,
    });
  }

  const itagNum = parseInt(itagOrSpecial, 10);
  if (!isNaN(itagNum)) {
    return client.download(urlOrInfo, { quality: itagNum });
  }

  // Fallback to highest progressive format
  return client.download(urlOrInfo, {
    quality: "highest",
    filter: (f) => f.hasVideo && f.hasAudio,
  });
}
