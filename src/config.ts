import { readFileSync, existsSync, lstatSync, statSync, accessSync, constants } from "node:fs";
import { resolve, join, extname, dirname } from "node:path";
import { homedir } from "node:os";
import sharp from "sharp";
import type { Idiom, ImageStackAssetConfig, SceneAnimate, SplashScreenLogoConfig, TvOSImageCreatorConfig } from "./types.js";
import { darkenHex } from "./utils/color.js";
import { maxRiseHold } from "./utils/rise-frames.js";
import { parseSelect } from "./utils/svg-scene.js";
import { checkVideoSize } from "./utils/video-size.js";
import { IDIOM_KEYS, IDIOM_SCALES, IDIOMS } from "./splash.js";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type DeepPartial<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends object ? DeepPartial<NonNullable<T[K]>> : T[K];
};

export interface CLIArgs {
  icon?: string;
  /** The brand on transparency drawn over backdrops; the icon when unset. */
  mark?: string;
  background?: string;
  color?: string;
  darkColor?: string;
  config?: string;
  output?: string;
  /** Write Images.xcassets directly into this directory instead of a zip. */
  outDir?: string;
  iconBorderRadius?: string;
  iconDark?: string;
  iconTinted?: string;
  /** Fraction of the 1024 canvas the mark covers on the iOS app icon. */
  iosIconScale?: string;
  /** Fraction of the shorter output side the mark covers on tvOS. */
  tvIconScale?: string;
  /** Programmatic config overrides; higher precedence than a config file, lower than explicit args. */
  overrides?: DeepPartial<TvOSImageCreatorConfig>;
}

function defaultOutputDirectory(): string {
  const desktop = join(homedir(), "Desktop");
  return existsSync(desktop) ? desktop : homedir();
}

function getDefaultConfig(
  iconImage: string,
  backgroundImage: string,
  backgroundColor: string,
  darkBackgroundColor: string,
): TvOSImageCreatorConfig {
  return {
    inputs: {
      iconImage,
      backgroundImage,
      backgroundColor,
      darkBackgroundColor,
      iconBorderRadius: 0,
    },
    output: {
      directory: defaultOutputDirectory(),
      mode: "zip",
    },
    brandAssets: {
      name: "AppIcon",
      iconScale: TV_ICON_SCALE,
      appIconSmall: {
        enabled: true,
        name: "App Icon",
        size: { width: 400, height: 240 },
        scales: ["1x", "2x"],
        layers: {
          front: { source: "icon" },
          middle: { source: "icon" },
          back: { source: "background" },
        },
      },
      appIconLarge: {
        enabled: true,
        name: "App Icon - App Store",
        size: { width: 1280, height: 768 },
        scales: ["1x"],
        layers: {
          front: { source: "icon" },
          middle: { source: "icon" },
          back: { source: "background" },
        },
      },
      topShelfImage: {
        enabled: true,
        name: "Top Shelf Image",
        size: { width: 1920, height: 720 },
        scales: ["1x", "2x"],
        filePrefix: "top",
      },
      topShelfImageWide: {
        enabled: true,
        name: "Top Shelf Image Wide",
        size: { width: 2320, height: 720 },
        scales: ["1x", "2x"],
        filePrefix: "wide",
      },
    },
    iosIcon: {
      enabled: true,
      name: "AppIcon",
      iconScale: IOS_ICON_SCALE,
    },
    splashScreen: {
      logo: {
        enabled: true,
        name: "SplashScreenLogo",
        baseSize: 200,
        filePrefix: "200-icon",
        idioms: {
          universal: { scales: [...IDIOM_SCALES.universal] },
          tv: { scales: [...IDIOM_SCALES.tv] },
        },
      },
      background: {
        enabled: true,
        name: "SplashScreenBackground",
        universal: {
          light: backgroundColor,
          dark: darkBackgroundColor,
        },
        tv: {
          light: backgroundColor,
          dark: darkBackgroundColor,
        },
      },
    },
    appStore: {
      enabled: false,
      iconScale: APP_STORE_ICON_SCALE,
      header: { enabled: true, center: true },
      searchResults: { enabled: true, center: true },
      universal: { enabled: true, center: true },
      eventCard: { enabled: false, center: true },
      eventDetails: { enabled: false, center: true },
      video: { fps: 30, codec: "hevc" },
    },
    xcassetsMeta: {
      author: "xcode",
      version: 1,
    },
  };
}

/**
 * A fully-populated config instance with placeholder inputs. Used to validate
 * `--set` paths and to coerce their values to the type each path expects.
 */
export function configShapeTemplate(): TvOSImageCreatorConfig {
  return getDefaultConfig("", "", "#000000", "#000000");
}

export const CONFIG_FILENAME = "tvos-assets.config.json";

/**
 * Locate a config file next to the process working directory. Only the current
 * directory is searched: walking up would make relative paths inside the config
 * ambiguous about which directory they resolve against.
 */
export function discoverConfigPath(cwd: string = process.cwd()): string | undefined {
  const candidate = join(cwd, CONFIG_FILENAME);
  return existsSync(candidate) && statSync(candidate).isFile() ? candidate : undefined;
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 10) {
    throw new Error("Config nesting too deep (max 10 levels). Check for circular or excessively nested objects.");
  }
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (DANGEROUS_KEYS.has(key)) continue;

    if (
      source[key] &&
      typeof source[key] === "object" &&
      !Array.isArray(source[key]) &&
      target[key] &&
      typeof target[key] === "object" &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(
        target[key] as Record<string, unknown>,
        source[key] as Record<string, unknown>,
        depth + 1,
      );
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

function assertNotSymlink(filePath: string, label: string): void {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symbolic link: ${filePath}`);
  }
}

const IMAGE_EXTENSIONS = new Set([".png", ".svg"]);

function assertImageExtension(filePath: string, label: string): void {
  const ext = extname(filePath).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(`${label} must be a PNG or SVG file (got "${ext}"): ${filePath}`);
  }
}

export function isSvgPath(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".svg";
}

/** The shortest video App Store Connect's specifications list for every placement; the longest is 30 s. */
const MIN_VIDEO_SECONDS = 5;

const SCENE_RULE_KEYS = ["select", "attributeName", "values", "dur", "begin", "keyTimes", "calcMode", "keySplines", "additive", "stagger"];

/**
 * The scene form of `appStore.<key>.animate`: `loop` for the video, `elements` for the motion written
 * into the SVG it plays, `art`: the placement's `source`, else its backdrop.
 */
function validateSceneAnimate(animate: SceneAnimate, key: string, art: string, noVideo: string): void {
  const label = `appStore.${key}.animate`;
  if (!isSvgPath(art)) {
    throw new Error(`${label} needs an SVG to play: appStore.${key}.source, or the backdrop (appStore.${key}.backgroundImage, appStore.backgroundImage or inputs.backgroundImage), got ${art}.`);
  }
  const min = MIN_VIDEO_SECONDS;
  if (key === "universal") {
    if (animate.loop !== undefined) throw new Error(`${label}.loop is not supported: ${noVideo}; give universal elements only, for its still.`);
  } else if (animate.loop === undefined) {
    throw new Error(`${label}.loop is required: the seconds the scene's video loops over, ${min} to 30.`);
  } else if (typeof animate.loop !== "number" || !Number.isFinite(animate.loop) || animate.loop < min || animate.loop > 30) {
    throw new Error(`Invalid ${label}.loop: "${String(animate.loop)}". Use ${min} to 30 seconds.`);
  }
  if (animate.elements === undefined) return;
  if (!Array.isArray(animate.elements)) throw new Error(`${label}.elements must be a list of rules.`);
  animate.elements.forEach((rule, i) => {
    const at = `${label}.elements[${i}]`;
    if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
      throw new Error(`${at} must be an object with select, attributeName, values and dur.`);
    }
    const unknown = Object.keys(rule).filter((k) => !SCENE_RULE_KEYS.includes(k));
    if (unknown.length > 0) throw new Error(`${at} has unknown keys: ${unknown.join(", ")}. Known: ${SCENE_RULE_KEYS.join(", ")}.`);
    try {
      parseSelect(rule.select);
    } catch (err) {
      throw new Error(`${at}.select: ${(err as Error).message}`);
    }
    if (typeof rule.attributeName !== "string" || !/^[A-Za-z][\w:-]*$/.test(rule.attributeName)) {
      throw new Error(`${at}.attributeName must be an attribute name such as opacity, got: "${String(rule.attributeName)}".`);
    }
    const values = typeof rule.values === "string" ? rule.values.split(";").map((v) => v.trim()).filter(Boolean) : [];
    if (values.length === 0) throw new Error(`${at}.values must hold one or more values separated by ";".`);
    if (typeof rule.dur !== "number" || !Number.isFinite(rule.dur) || !(rule.dur > 0)) {
      throw new Error(`${at}.dur must be seconds above 0, got: "${String(rule.dur)}".`);
    }
    if (animate.loop !== undefined) {
      const cycles = animate.loop / rule.dur;
      if (Math.abs(cycles - Math.round(cycles)) > 1e-6) {
        throw new Error(`${at}.dur (${rule.dur} s) does not divide the ${animate.loop} s loop, so the loop would jump.`);
      }
    }
    if (rule.begin !== undefined && (typeof rule.begin !== "number" || !Number.isFinite(rule.begin))) {
      throw new Error(`${at}.begin must be seconds, got: "${String(rule.begin)}".`);
    }
    if (rule.keyTimes !== undefined) {
      const count = typeof rule.keyTimes === "string" ? rule.keyTimes.split(";").filter((v) => v.trim()).length : 0;
      if (count !== values.length) throw new Error(`${at}.keyTimes has ${count} entries for ${values.length} values; they go one to one.`);
    }
    if (rule.calcMode !== undefined && !["linear", "discrete", "spline"].includes(rule.calcMode)) {
      throw new Error(`${at}.calcMode must be linear, discrete or spline, got: "${String(rule.calcMode)}".`);
    }
    if (rule.keySplines !== undefined && rule.calcMode !== "spline") throw new Error(`${at}.keySplines needs calcMode "spline".`);
    if (rule.additive !== undefined && !["replace", "sum"].includes(rule.additive)) {
      throw new Error(`${at}.additive must be replace or sum, got: "${String(rule.additive)}".`);
    }
    if (rule.stagger !== undefined && typeof rule.stagger !== "boolean") throw new Error(`${at}.stagger must be true or false.`);
  });
}

function validateImagePath(rawPath: string, label: string): string {
  const resolved = resolve(rawPath);
  if (!existsSync(resolved)) {
    throw new Error(`${label} not found: ${resolved}`);
  }
  assertNotSymlink(resolved, label);
  assertImageExtension(resolved, label);
  return resolved;
}

const VIDEO_EXTENSIONS = new Set([".mov", ".mp4", ".m4v"]);

function validateVideoPath(rawPath: string, label: string): string {
  const resolved = resolve(rawPath);
  if (!existsSync(resolved)) {
    throw new Error(`${label} not found: ${resolved}`);
  }
  assertNotSymlink(resolved, label);
  const ext = extname(resolved).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(ext)) {
    throw new Error(`${label} must be a .mov, .mp4 or .m4v file (got "${ext}"): ${resolved}`);
  }
  return resolved;
}

const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".wav", ".aif", ".aiff"]);

function validateAudioPath(rawPath: string, label: string): string {
  const resolved = resolve(rawPath);
  if (!existsSync(resolved)) {
    throw new Error(`${label} not found: ${resolved}`);
  }
  assertNotSymlink(resolved, label);
  const ext = extname(resolved).toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext)) {
    throw new Error(`${label} must be a .mp3, .m4a, .aac, .wav or .aiff file (got "${ext}"): ${resolved}`);
  }
  return resolved;
}

const HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;

const SAFE_ASSET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9 _-]*$/;

function validateAssetName(name: string, label: string): void {
  if (!SAFE_ASSET_NAME.test(name)) {
    throw new Error(
      `Invalid ${label} name: "${name}". Names must start with a letter or number and contain only letters, numbers, spaces, hyphens, and underscores.`,
    );
  }
}

const MISSING_ICON_MESSAGE =
  "Icon image is required. Use --icon, set inputs.iconImage in config, or supply art for " +
  "every icon layer (--layer-front and --layer-middle) so the icon can be assembled from it.";

/**
 * Whether any icon layer art was supplied at all, anywhere in the incoming
 * config. Deliberately permissive: a false positive only defers the missing-icon
 * error to the post-merge check, which throws the same message once every layer
 * is resolved. It exists so a run with no inputs still names the icon first.
 */
function mayAssembleIcon(...sources: (DeepPartial<TvOSImageCreatorConfig> | undefined)[]): boolean {
  return sources.some((source) => {
    const brand = source?.brandAssets;
    return [brand?.appIconSmall, brand?.appIconLarge].some(
      (stack) => stack?.layers?.front?.imagePath ?? stack?.layers?.middle?.imagePath,
    );
  });
}

/** Apple stacks imagestack layers back to front, and so does an assembled icon. */
const STACKING_ORDER = ["back", "middle", "front"] as const;

/**
 * The layer art this stack's icon can be assembled from, in stacking order, or
 * undefined when it cannot.
 *
 * Only `source: "icon"` layers count: a `background` layer is the backdrop, not
 * part of the icon. Every one of them must carry its own `imagePath`, because a
 * layer without one falls back to `inputs.iconImage`, the very thing being
 * derived.
 */
function assemblyLayers(stack: ImageStackAssetConfig): string[] | undefined {
  const paths = STACKING_ORDER.map((key) => stack.layers[key])
    .filter((layer) => layer.source === "icon")
    .map((layer) => layer.imagePath);

  if (paths.length === 0) return undefined;
  return paths.every((path): path is string => Boolean(path)) ? paths : undefined;
}

/**
 * Apple's iOS icon grid centres the primary shape at about 80% of the canvas,
 * with roughly a 10% margin. tvOS wants more room: the guidance is a 10-15%
 * safe margin on each layer, since a focused icon scales up and its layers
 * slide against each other, so 0.75 sits inside that band at 12.5% a side.
 */
const IOS_ICON_SCALE = 0.8;
const TV_ICON_SCALE = 0.75;
/** Fraction of the art safe area's shorter side; the margin keeps the mark off the safe-area edge. */
const APP_STORE_ICON_SCALE = 0.8;

function resolveIconScale(raw: unknown, label: string, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const scale = Number(raw);
  if (!Number.isFinite(scale) || scale <= 0 || scale > 1) {
    throw new Error(`Invalid ${label}: "${String(raw)}". Use a number greater than 0 and at most 1.`);
  }
  return scale;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 1.8 kept `universal` and `tv` on the logo itself; they move into `idioms`, where an `idioms` entry wins. */
function foldLegacySplashIdioms<T>(source: T): T {
  const splash = isRecord(source) ? source.splashScreen : undefined;
  const logo = isRecord(splash) ? splash.logo : undefined;
  if (!isRecord(splash) || !isRecord(logo) || !("universal" in logo || "tv" in logo)) return source;

  const { universal, tv, ...rest } = logo;
  const idioms = isRecord(rest.idioms) ? rest.idioms : {};
  const folded: Record<string, unknown> = {};
  for (const [key, legacy] of [["universal", universal], ["tv", tv]] as const) {
    if (legacy === undefined) continue;
    const current = idioms[key];
    folded[key] = isRecord(legacy) && isRecord(current) ? { ...legacy, ...current } : (current ?? legacy);
  }
  return { ...source, splashScreen: { ...splash, logo: { ...rest, idioms: { ...idioms, ...folded } } } };
}

function checkPointSize(value: unknown, label: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${label}: "${String(value)}". Use a whole number of points, 1 or more.`);
  }
}

function optionalImagePath(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error(`Invalid ${label}: "${String(raw)}". Use a path to a PNG or SVG.`);
  const trimmed = raw.trim();
  return trimmed ? validateImagePath(trimmed, label) : undefined;
}

/** Every art file the splash logo draws from, labelled for error messages. */
function splashArt(logo: SplashScreenLogoConfig): Array<{ path: string | undefined; label: string }> {
  return [
    { path: logo.image, label: "Splash logo image" },
    { path: logo.darkImage, label: "Splash logo dark image" },
    ...Object.entries(logo.idioms ?? {}).flatMap(([idiom, entry]) => [
      { path: entry?.image, label: `Splash logo ${idiom} image` },
      { path: entry?.darkImage, label: `Splash logo ${idiom} dark image` },
    ]),
  ];
}

/** Validate the splash logo, resolve its art paths and give each device type Apple's scales when it names none. */
function resolveSplashLogo(logo: SplashScreenLogoConfig): void {
  checkPointSize(logo.baseSize, "splashScreen.logo.baseSize");
  logo.image = optionalImagePath(logo.image, "splashScreen.logo.image");
  logo.darkImage = optionalImagePath(logo.darkImage, "splashScreen.logo.darkImage");

  const idioms: unknown = logo.idioms;
  if (!isRecord(idioms)) {
    throw new Error(`Invalid splashScreen.logo.idioms: use an object keyed by ${IDIOMS.join(", ")}.`);
  }
  // Built fresh: an entry may still be the caller's own override object.
  const resolved: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(idioms)) {
    const label = `splashScreen.logo.idioms.${key}`;
    if (!(IDIOMS as string[]).includes(key)) {
      throw new Error(`Unknown device type "${key}" in splashScreen.logo.idioms. Use ${IDIOMS.join(", ")}.`);
    }
    if (!isRecord(entry)) {
      throw new Error(`Invalid ${label}: use an object with ${IDIOM_KEYS.join(", ")}.`);
    }
    for (const field of Object.keys(entry)) {
      if (!(IDIOM_KEYS as readonly string[]).includes(field)) {
        throw new Error(`Unknown key "${field}" in ${label}. Use ${IDIOM_KEYS.join(", ")}.`);
      }
    }

    const allowed = IDIOM_SCALES[key as Idiom];
    const scales = entry.scales ?? [...allowed];
    if (!Array.isArray(scales) || scales.length === 0) {
      throw new Error(`Invalid ${label}.scales: list at least one of ${allowed.join(", ")}.`);
    }
    for (const scale of scales) {
      if (!(allowed as readonly unknown[]).includes(scale)) {
        throw new Error(`Invalid ${label}.scales: "${String(scale)}". Apple lists ${allowed.join(", ")} for ${key}.`);
      }
    }
    if (new Set(scales).size !== scales.length) {
      throw new Error(`Invalid ${label}.scales: each scale may appear once.`);
    }
    if (entry.size !== undefined) checkPointSize(entry.size, `${label}.size`);

    resolved[key] = {
      ...entry,
      scales: [...scales],
      image: optionalImagePath(entry.image, `${label}.image`),
      darkImage: optionalImagePath(entry.darkImage, `${label}.darkImage`),
    };
  }
  if (!isRecord(resolved.universal)) {
    throw new Error("splashScreen.logo.idioms.universal is required: it is the logo every device falls back to.");
  }
  logo.idioms = resolved as SplashScreenLogoConfig["idioms"];
}

const MAX_CONFIG_SIZE = 1024 * 1024; // 1 MB

export function resolveConfig(cliArgs: CLIArgs): TvOSImageCreatorConfig {
  let fileConfig: Partial<TvOSImageCreatorConfig> = {};

  // Load config file if specified
  if (cliArgs.config) {
    const configPath = resolve(cliArgs.config);
    if (!existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }
    const configStat = statSync(configPath);
    if (configStat.size > MAX_CONFIG_SIZE) {
      throw new Error(`Config file too large (${(configStat.size / 1024).toFixed(0)}KB). Maximum is 1MB.`);
    }
    const raw = readFileSync(configPath, "utf-8");
    try {
      fileConfig = JSON.parse(raw, (key, value) => {
        if (DANGEROUS_KEYS.has(key)) return undefined;
        return value;
      }) as Partial<TvOSImageCreatorConfig>;
    } catch {
      throw new Error(
        `Invalid JSON in config file: ${configPath}. Check for syntax errors (missing commas, trailing commas, unquoted keys).`,
      );
    }
  }

  // Determine input values: explicit args beat programmatic overrides (--set), which beat the config file
  const overrideInputs = cliArgs.overrides?.inputs;
  const iconImage = (cliArgs.icon ?? overrideInputs?.iconImage ?? fileConfig.inputs?.iconImage ?? "").trim();
  const backgroundImage = (
    cliArgs.background ??
    overrideInputs?.backgroundImage ??
    fileConfig.inputs?.backgroundImage ??
    ""
  ).trim();
  const backgroundColor = (
    cliArgs.color ??
    overrideInputs?.backgroundColor ??
    fileConfig.inputs?.backgroundColor ??
    ""
  ).trim();

  // An icon is required unless parallax layer art can be assembled into one.
  // Whether it actually can is only knowable after the merge resolves every
  // layer, so this reports the clear-cut case and defers the rest.
  if (!iconImage && !mayAssembleIcon(fileConfig, cliArgs.overrides)) {
    throw new Error(MISSING_ICON_MESSAGE);
  }
  if (!backgroundImage) {
    throw new Error("Background image is required. Use --background or set inputs.backgroundImage in config.");
  }
  if (!backgroundColor) {
    throw new Error("Background color is required. Use --color or set inputs.backgroundColor in config.");
  }

  const resolvedIcon = iconImage ? validateImagePath(iconImage, "Icon image") : "";
  const resolvedBg = validateImagePath(backgroundImage, "Background image");

  // Validate color format
  if (!HEX_PATTERN.test(backgroundColor)) {
    throw new Error(`Invalid color format: "${backgroundColor}". Use hex format like "#B43939".`);
  }

  // Resolve dark background color: CLI > --set > config file > auto-darkened from backgroundColor
  const rawDarkColor = (
    cliArgs.darkColor ??
    overrideInputs?.darkBackgroundColor ??
    fileConfig.inputs?.darkBackgroundColor ??
    ""
  ).trim();
  const darkBackgroundColor = rawDarkColor || darkenHex(backgroundColor);

  // Validate dark color format
  if (!HEX_PATTERN.test(darkBackgroundColor)) {
    throw new Error(`Invalid dark color format: "${rawDarkColor}". Use hex format like "#B43939".`);
  }

  // Parse icon border radius: CLI > --set > config file > default (0)
  const rawBorderRadius =
    cliArgs.iconBorderRadius ?? overrideInputs?.iconBorderRadius ?? fileConfig.inputs?.iconBorderRadius;
  const iconBorderRadius = rawBorderRadius !== undefined ? Number(rawBorderRadius) : 0;
  if (!Number.isInteger(iconBorderRadius) || iconBorderRadius < 0) {
    throw new Error(
      `Invalid icon border radius: "${rawBorderRadius}". Must be a non-negative integer.`,
    );
  }

  // Build default config with resolved values
  const defaults = getDefaultConfig(resolvedIcon, resolvedBg, backgroundColor, darkBackgroundColor);

  // Merge: file config overrides defaults, programmatic overrides beat the file, then CLI args win
  let merged = deepMerge(
    defaults as unknown as Record<string, unknown>,
    foldLegacySplashIdioms(fileConfig) as unknown as Record<string, unknown>,
  ) as unknown as TvOSImageCreatorConfig;
  if (cliArgs.overrides) {
    merged = deepMerge(
      merged as unknown as Record<string, unknown>,
      foldLegacySplashIdioms(cliArgs.overrides) as unknown as Record<string, unknown>,
    ) as unknown as TvOSImageCreatorConfig;
  }

  // Validate user-controlled asset names
  validateAssetName(merged.brandAssets.name, "brandAssets.name");
  validateAssetName(merged.brandAssets.appIconSmall.name, "brandAssets.appIconSmall.name");
  validateAssetName(merged.brandAssets.appIconLarge.name, "brandAssets.appIconLarge.name");
  validateAssetName(merged.brandAssets.topShelfImage.name, "brandAssets.topShelfImage.name");
  validateAssetName(merged.brandAssets.topShelfImageWide.name, "brandAssets.topShelfImageWide.name");
  validateAssetName(merged.splashScreen.logo.name, "splashScreen.logo.name");
  validateAssetName(merged.splashScreen.background.name, "splashScreen.background.name");
  validateAssetName(merged.iosIcon.name, "iosIcon.name");

  // Validate splash screen color overrides from config file
  if (merged.splashScreen.background.enabled) {
    const colorFields = [
      { value: merged.splashScreen.background.universal.light, label: "splashScreen.background.universal.light" },
      { value: merged.splashScreen.background.universal.dark, label: "splashScreen.background.universal.dark" },
      { value: merged.splashScreen.background.tv.light, label: "splashScreen.background.tv.light" },
      { value: merged.splashScreen.background.tv.dark, label: "splashScreen.background.tv.dark" },
    ];
    for (const { value, label } of colorFields) {
      if (!HEX_PATTERN.test(value)) {
        throw new Error(`Invalid color in ${label}: "${value}". Use hex format like "#B43939".`);
      }
    }
  }

  if (merged.splashScreen.logo.enabled) resolveSplashLogo(merged.splashScreen.logo);

  // Ensure CLI args always win for inputs
  merged.inputs.iconImage = resolvedIcon;
  merged.inputs.backgroundImage = resolvedBg;
  merged.inputs.backgroundColor = backgroundColor;
  merged.inputs.darkBackgroundColor = darkBackgroundColor;
  merged.inputs.iconBorderRadius = iconBorderRadius;

  const rawMark = (cliArgs.mark ?? merged.inputs.markImage ?? "").trim();
  merged.inputs.markImage = rawMark ? validateImagePath(rawMark, "Mark image") : undefined;

  // Optional iOS appearance-variant icons: CLI > config file; validated when present
  const rawIconDark = (cliArgs.iconDark ?? merged.inputs.iconDarkImage ?? "").trim();
  merged.inputs.iconDarkImage = rawIconDark
    ? validateImagePath(rawIconDark, "Dark icon image")
    : undefined;
  const rawIconTinted = (cliArgs.iconTinted ?? merged.inputs.iconTintedImage ?? "").trim();
  merged.inputs.iconTintedImage = rawIconTinted
    ? validateImagePath(rawIconTinted, "Tinted icon image")
    : undefined;

  // Optional per-layer parallax art on imagestacks
  for (const [stackKey, stack] of [
    ["appIconSmall", merged.brandAssets.appIconSmall],
    ["appIconLarge", merged.brandAssets.appIconLarge],
  ] as const) {
    for (const layerKey of ["front", "middle", "back"] as const) {
      const layer = stack.layers[layerKey];
      if (layer.imagePath) {
        layer.imagePath = validateImagePath(
          layer.imagePath,
          `brandAssets.${stackKey}.layers.${layerKey}.imagePath`,
        );
      }
    }
  }

  merged.iosIcon.iconScale = resolveIconScale(
    cliArgs.iosIconScale ?? merged.iosIcon.iconScale,
    "iosIcon.iconScale",
    IOS_ICON_SCALE,
  );
  merged.brandAssets.iconScale = resolveIconScale(
    cliArgs.tvIconScale ?? merged.brandAssets.iconScale,
    "brandAssets.iconScale",
    TV_ICON_SCALE,
  );
  merged.appStore.iconScale = resolveIconScale(
    merged.appStore.iconScale,
    "appStore.iconScale",
    APP_STORE_ICON_SCALE,
  );
  const optionalImage = (raw: string | undefined, label: string): string | undefined => {
    const trimmed = (raw ?? "").trim();
    return trimmed ? validateImagePath(trimmed, label) : undefined;
  };
  for (const key of ["topShelfImage", "topShelfImageWide"] as const) {
    const shelf = merged.brandAssets[key];
    shelf.backgroundImage = optionalImage(shelf.backgroundImage, `brandAssets.${key}.backgroundImage`);
    shelf.iconImage = optionalImage(shelf.iconImage, `brandAssets.${key}.iconImage`);
    if (shelf.iconScale !== undefined && shelf.iconScale !== null) {
      shelf.iconScale = resolveIconScale(shelf.iconScale, `brandAssets.${key}.iconScale`, merged.brandAssets.iconScale);
    }
  }
  merged.appStore.backgroundImage = optionalImage(merged.appStore.backgroundImage, "appStore.backgroundImage");
  merged.appStore.centerImage = optionalImage(merged.appStore.centerImage, "appStore.centerImage");
  // App Store Connect: universal is an image only; every video runs 5-30 s.
  const NO_VIDEO = "App Store Connect takes no video for the universal asset";
  for (const key of ["header", "searchResults", "universal", "eventCard", "eventDetails"] as const) {
    const placement = merged.appStore[key];
    const event = key === "eventCard" || key === "eventDetails";
    placement.backgroundImage = optionalImage(placement.backgroundImage, `appStore.${key}.backgroundImage`);
    placement.centerImage = optionalImage(placement.centerImage, `appStore.${key}.centerImage`);
    const rawVideo = (placement.video ?? "").trim();
    if (rawVideo && key === "universal") throw new Error(`appStore.universal.video is not supported: ${NO_VIDEO}.`);
    placement.video = rawVideo ? validateVideoPath(rawVideo, `appStore.${key}.video`) : undefined;
    placement.source = optionalImage(placement.source, `appStore.${key}.source`);
    if (event && placement.enabled && merged.appStore.enabled && !placement.source) {
      throw new Error(`appStore.${key} needs a source: Apple publishes no safe area for In-App Event media to place the icon in.`);
    }
    if (placement.animate) {
      const kinds = Object.keys(placement.animate);
      if (kinds.length > 0 && kinds.every((kind) => kind === "loop" || kind === "elements")) {
        const art = placement.source ?? placement.backgroundImage ?? merged.appStore.backgroundImage ?? merged.inputs.backgroundImage;
        validateSceneAnimate(placement.animate as SceneAnimate, key, art, NO_VIDEO);
      } else {
        const hold = (placement.animate as { hold?: number }).hold;
        const motions = kinds.filter((kind) => kind !== "hold");
        if (motions.length !== 1 || (motions[0] !== "rows" && motions[0] !== "rise")) {
          throw new Error(`appStore.${key}.animate takes one of rows or rise, got: ${motions.join(", ") || "neither"}.`);
        }
        const kind = motions[0];
        const seconds = (placement.animate as Record<string, number>)[kind];
        const min = MIN_VIDEO_SECONDS;
        if (key === "universal") throw new Error(`appStore.universal.animate is not supported: ${NO_VIDEO}.`);
        if (!placement.source || !isSvgPath(placement.source)) {
          throw new Error(`appStore.${key}.animate needs an SVG appStore.${key}.source with its cards in a <mask>.`);
        }
        if (!Number.isFinite(seconds) || seconds < min || seconds > 30) {
          throw new Error(`Invalid appStore.${key}.animate.${kind}: "${String(seconds)}". Use ${min} to 30 seconds.`);
        }
        if (hold !== undefined) {
          if (kind !== "rise") throw new Error(`appStore.${key}.animate.hold goes with rise: it is how long a risen card stays up.`);
          const most = maxRiseHold(seconds);
          if (!Number.isFinite(hold) || hold < 0 || hold > most) {
            throw new Error(`Invalid appStore.${key}.animate.hold: "${String(hold)}". Use 0 to ${most} seconds in a ${seconds} s loop.`);
          }
        }
      }
    }
  }
  const video = merged.appStore.video;
  if (video.fps !== 30 && video.fps !== 60) {
    throw new Error(`Invalid appStore.video.fps: "${String(video.fps)}". Use 30 or 60.`);
  }
  if (video.codec !== "hevc" && video.codec !== "h264" && video.codec !== "prores") {
    throw new Error(`Invalid appStore.video.codec: "${String(video.codec)}". Use "hevc", "h264" or "prores".`);
  }
  if (merged.appStore.universal.videoSize != null) {
    throw new Error(`appStore.universal.videoSize is not supported: ${NO_VIDEO}.`);
  }
  for (const key of ["header", "searchResults", "eventCard", "eventDetails"] as const) {
    const placement = merged.appStore[key];
    placement.videoSize = placement.videoSize == null ? undefined : checkVideoSize(key, placement.videoSize, video.fps, video.codec);
  }
  const rawAudio = (video.audio ?? "").trim();
  video.audio = rawAudio ? validateAudioPath(rawAudio, "appStore.video.audio") : undefined;
  for (const key of ["audioStart", "audioEnd"] as const) {
    const value = video[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
      throw new Error(`Invalid appStore.video.${key}: "${String(value)}". Use seconds into the audio, 0 or more.`);
    }
  }
  if (video.audioStart !== undefined && video.audioEnd !== undefined && video.audioEnd <= video.audioStart) {
    throw new Error(`appStore.video.audioEnd (${video.audioEnd}) must come after audioStart (${video.audioStart}).`);
  }

  // With no icon input, assemble one from the parallax layer art. Assigned
  // unconditionally so a config file cannot inject a derived value.
  merged.inputs.iconAssembledFrom = resolvedIcon
    ? undefined
    : assemblyLayers(merged.brandAssets.appIconLarge) ??
      assemblyLayers(merged.brandAssets.appIconSmall);

  if (!resolvedIcon && !merged.inputs.iconAssembledFrom) {
    throw new Error(MISSING_ICON_MESSAGE);
  }

  // Apply CLI output overrides; --out-dir wins and switches to direct-directory mode
  if (cliArgs.output) {
    merged.output.directory = cliArgs.output;
  }
  if (cliArgs.outDir) {
    merged.output.directory = cliArgs.outDir;
    merged.output.mode = "dir";
  }
  if (merged.output.mode !== "zip" && merged.output.mode !== "dir") {
    throw new Error(`Invalid output.mode: "${String(merged.output.mode)}". Use "zip" or "dir".`);
  }

  // Resolve output directory to absolute path
  merged.output.directory = resolve(merged.output.directory);

  // Validate output directory is writable
  const outputDir = merged.output.directory;
  try {
    if (existsSync(outputDir)) {
      accessSync(outputDir, constants.W_OK);
    } else {
      // Walk up to the nearest existing ancestor
      let ancestor = dirname(outputDir);
      while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) {
        ancestor = dirname(ancestor);
      }
      accessSync(ancestor, constants.W_OK);
    }
  } catch {
    throw new Error(`Output directory is not writable: ${outputDir}`);
  }

  return merged;
}

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
const MAX_DIMENSION = 8192;
const ICON_MIN = 1024;
const BG_MIN_WIDTH = 2320;
const BG_MIN_HEIGHT = 720;
const BG_RECOMMENDED_WIDTH = 4640;
const BG_RECOMMENDED_HEIGHT = 1440;

export interface ImageValidationResult {
  warnings: string[];
  iconSourceSize: number;
}

export async function validateInputImages(
  config: TvOSImageCreatorConfig,
): Promise<ImageValidationResult> {
  const warnings: string[] = [];

  // Check file sizes
  const iconSize = statSync(config.inputs.iconImage).size;
  const bgSize = statSync(config.inputs.backgroundImage).size;

  if (iconSize > MAX_FILE_SIZE) {
    warnings.push(
      `Icon file is ${(iconSize / 1024 / 1024).toFixed(1)}MB. Files over 50MB may cause high memory usage.`,
    );
  }
  if (bgSize > MAX_FILE_SIZE) {
    warnings.push(
      `Background file is ${(bgSize / 1024 / 1024).toFixed(1)}MB. Files over 50MB may cause high memory usage.`,
    );
  }

  // Read image dimensions
  const [iconMeta, bgMeta] = await Promise.all([
    sharp(config.inputs.iconImage).metadata(),
    sharp(config.inputs.backgroundImage).metadata(),
  ]);

  // Verify actual format matches the extension (rename is not enough)
  const iconIsSvg = isSvgPath(config.inputs.iconImage);
  const bgIsSvg = isSvgPath(config.inputs.backgroundImage);
  if (iconMeta.format !== (iconIsSvg ? "svg" : "png")) {
    throw new Error(
      `Icon file is not valid ${iconIsSvg ? "SVG" : "PNG"} data (detected ${iconMeta.format ?? "unknown"} format).`,
    );
  }
  if (bgMeta.format !== (bgIsSvg ? "svg" : "png")) {
    throw new Error(
      `Background file is not valid ${bgIsSvg ? "SVG" : "PNG"} data (detected ${bgMeta.format ?? "unknown"} format).`,
    );
  }

  const iconW = iconMeta.width ?? 0;
  const iconH = iconMeta.height ?? 0;
  const bgW = bgMeta.width ?? 0;
  const bgH = bgMeta.height ?? 0;

  // Raster minimums don't apply to vector inputs: SVGs rasterize at whatever density is needed
  if (!iconIsSvg && (iconW < ICON_MIN || iconH < ICON_MIN)) {
    throw new Error(
      `Icon image is too small (${iconW}x${iconH}). Minimum size is ${ICON_MIN}x${ICON_MIN}px.`,
    );
  }

  if (!bgIsSvg && (bgW < BG_MIN_WIDTH || bgH < BG_MIN_HEIGHT)) {
    throw new Error(
      `Background image is too small (${bgW}x${bgH}). Minimum size is ${BG_MIN_WIDTH}x${BG_MIN_HEIGHT}px.`,
    );
  }

  // Background recommended: 4640×1440
  if (!bgIsSvg && (bgW < BG_RECOMMENDED_WIDTH || bgH < BG_RECOMMENDED_HEIGHT)) {
    warnings.push(
      `Background image (${bgW}x${bgH}) is below recommended ${BG_RECOMMENDED_WIDTH}x${BG_RECOMMENDED_HEIGHT}px. Top Shelf @2x output may show upscaling artifacts.`,
    );
  }

  // Optional inputs (variant icons, per-layer art): verify data format matches extension
  const optionalInputs: Array<{ path: string | undefined; label: string }> = [
    { path: config.inputs.markImage, label: "Mark image" },
    { path: config.inputs.iconDarkImage, label: "Dark icon image" },
    { path: config.inputs.iconTintedImage, label: "Tinted icon image" },
    { path: config.brandAssets.appIconSmall.layers.front.imagePath, label: "appIconSmall front layer" },
    { path: config.brandAssets.appIconSmall.layers.middle.imagePath, label: "appIconSmall middle layer" },
    { path: config.brandAssets.appIconSmall.layers.back.imagePath, label: "appIconSmall back layer" },
    { path: config.brandAssets.appIconLarge.layers.front.imagePath, label: "appIconLarge front layer" },
    { path: config.brandAssets.appIconLarge.layers.middle.imagePath, label: "appIconLarge middle layer" },
    { path: config.brandAssets.appIconLarge.layers.back.imagePath, label: "appIconLarge back layer" },
    { path: config.brandAssets.topShelfImage.backgroundImage, label: "topShelfImage background" },
    { path: config.brandAssets.topShelfImageWide.backgroundImage, label: "topShelfImageWide background" },
    ...(config.splashScreen.logo.enabled ? splashArt(config.splashScreen.logo) : []),
  ];
  for (const { path, label } of optionalInputs) {
    if (!path) continue;
    const meta = await sharp(path).metadata();
    const expected = isSvgPath(path) ? "svg" : "png";
    if (meta.format !== expected) {
      throw new Error(
        `${label} is not valid ${expected.toUpperCase()} data (detected ${meta.format ?? "unknown"} format): ${path}`,
      );
    }
  }

  // Warn on very large dimensions
  if (iconW > MAX_DIMENSION || iconH > MAX_DIMENSION) {
    warnings.push(
      `Icon image is very large (${iconW}x${iconH}). Processing may use significant memory.`,
    );
  }
  if (bgW > MAX_DIMENSION || bgH > MAX_DIMENSION) {
    warnings.push(
      `Background image is very large (${bgW}x${bgH}). Processing may use significant memory.`,
    );
  }

  // Warn if icon is not square (will be letterboxed)
  if (iconW !== iconH) {
    warnings.push(
      `Icon image is not square (${iconW}x${iconH}). The icon will be letterboxed to fit a square canvas.`,
    );
  }

  const iconSourceSize = Math.min(iconW, iconH);

  // Warn if iconBorderRadius is larger than half the source size
  if (config.inputs.iconBorderRadius > iconSourceSize / 2) {
    warnings.push(
      `iconBorderRadius (${config.inputs.iconBorderRadius}) exceeds half the icon size (${iconSourceSize / 2}). Values above iconSourceSize/2 are clamped to produce a circle.`,
    );
  }

  return { warnings, iconSourceSize };
}
