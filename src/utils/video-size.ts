import type { AppStoreVideoCodec } from "../types.js";

export interface VideoSize {
  width: number;
  height: number;
}

/** H.264 Level 5.2: the most 16x16 macroblocks in a frame, and the most in a second. */
const H264_LEVEL_52_FRAME = 36864;
const H264_LEVEL_52_RATE = 2073600;

/**
 * Whether an H.264 video of this size and rate stays within Level 5.2. x264 marks a bigger one
 * Level 6.0, and Apple's hardware decoder draws damaged blocks in those files (measured with
 * VideoToolbox against a software decode of the same file).
 */
export function h264Fits(width: number, height: number, fps: number): boolean {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  return blocks <= H264_LEVEL_52_FRAME && blocks * fps <= H264_LEVEL_52_RATE;
}

/**
 * The size a video is written at when none is set: the canvas, except an H.264 video too big for
 * Level 5.2, which gets the largest size of the same shape that fits. Only search results,
 * 3840x2560, is that big: as H.264 it is 3744x2496 at 30 fps and 3600x2400 at 60 fps. HEVC and
 * ProRes keep the canvas size.
 */
export function videoSize(width: number, height: number, fps: number, codec: AppStoreVideoCodec): VideoSize {
  if (codec !== "h264" || h264Fits(width, height, fps)) return { width, height };
  let closest: VideoSize | undefined;
  for (let rows = Math.floor(height / 16); rows > 0; rows--) {
    const columns = (rows * width) / height;
    if (!h264Fits(Math.round(columns) * 16, rows * 16, fps)) continue;
    if (Number.isInteger(columns)) return { width: columns * 16, height: rows * 16 };
    closest ??= { width: Math.round(columns) * 16, height: rows * 16 };
  }
  return closest ?? { width, height };
}

/** The smallest and largest video App Store Connect's specifications list for each placement. */
export const VIDEO_SIZE_RANGE = {
  header: { min: { width: 3840, height: 1646 }, max: { width: 3840, height: 1646 } },
  searchResults: { min: { width: 1920, height: 1280 }, max: { width: 3840, height: 2560 } },
  eventCard: { min: { width: 1920, height: 1080 }, max: { width: 3840, height: 2160 } },
  eventDetails: { min: { width: 1080, height: 1920 }, max: { width: 2160, height: 3840 } },
} as const;

export type VideoPlacement = keyof typeof VIDEO_SIZE_RANGE;

/**
 * Check a `videoSize` setting for a placement: whole even pixels, the placement's shape, inside
 * the range App Store Connect lists, and small enough for H.264 when that is the codec.
 */
export function checkVideoSize(placement: VideoPlacement, value: unknown, fps: number, codec: AppStoreVideoCodec): VideoSize {
  const label = `appStore.${placement}.videoSize`;
  const { width, height } = (value ?? {}) as Partial<VideoSize>;
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error(`Invalid ${label}: use { "width": <pixels>, "height": <pixels> } in whole numbers.`);
  }
  const size = { width: width as number, height: height as number };
  const text = `${size.width}x${size.height}`;
  const { min, max } = VIDEO_SIZE_RANGE[placement];
  const range = min.width === max.width ? `only ${max.width}x${max.height}` : `${min.width}x${min.height} to ${max.width}x${max.height}`;
  if (size.width % 2 !== 0 || size.height % 2 !== 0) {
    throw new Error(`Invalid ${label}: ${text}. Width and height must be even numbers.`);
  }
  if (size.width < min.width || size.width > max.width || size.height < min.height || size.height > max.height) {
    throw new Error(`Invalid ${label}: ${text}. App Store Connect takes ${range} for this placement.`);
  }
  if (size.width * max.height !== size.height * max.width) {
    throw new Error(`Invalid ${label}: ${text} is not the shape of this placement (${max.width}x${max.height}).`);
  }
  if (codec === "h264" && !h264Fits(size.width, size.height, fps)) {
    const fit = videoSize(max.width, max.height, fps, codec);
    throw new Error(
      `Invalid ${label}: ${text} is too big for H.264 at ${fps} fps, and Apple's hardware decoder plays such a file with damaged blocks. ` +
        `Use ${fit.width}x${fit.height} or smaller, or set appStore.video.codec to "hevc".`,
    );
  }
  return size;
}
