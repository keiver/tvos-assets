import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, basename, extname, relative, dirname, sep } from "node:path";
import sharp from "sharp";
import type { TvOSImageCreatorConfig } from "../types.js";
import { safeWriteFile } from "../utils/fs.js";
import { displayPath, isUpward, tildify } from "../utils/paths.js";
import { renderPreviewHtml } from "./preview-html.js";
import { APP_STORE_ASSETS } from "./app-store.js";
import { placementVideoSize } from "./app-store-video.js";
import { scaleMultiplier } from "../utils/image-processing.js";

/** Long edge of the embedded thumbnails, in CSS pixels before device scaling. */
const THUMB_MAX_EDGE = 640;
const THUMB_QUALITY = 82;

export interface PreviewAsset {
  /** Filename as written into the catalog. */
  filename: string;
  /** True pixel dimensions of the written file, not the thumbnail. */
  width: number;
  height: number;
  /** Key into the image table; several assets may share one entry. */
  imageKey: string;
  hasAlpha: boolean;
  /** Short qualifier shown next to the filename (scale, idiom, appearance). */
  note?: string;
  /** Link to the real file on disk, so a thumbnail can open the full-size original. */
  href?: string;
  /** Art safe area as fractions of the image, drawn as an outline over the thumbnail. */
  safeArea?: { left: number; top: number; width: number; height: number };
}

export interface PreviewParallax {
  label: string;
  width: number;
  height: number;
  /** Back to front, so DOM order matches stacking order. */
  layers: { name: string; imageKey: string }[];
}

export interface PreviewSwatch {
  hex: string;
  idiom: string;
  appearance: string;
}

/** A device screen in points with the splash logo it would show, at the logo's own point size. */
export interface PreviewScreen {
  device: string;
  appearance: "light" | "dark";
  width: number;
  height: number;
  /** The splash color for this device and appearance; the page's own when there is no colorset. */
  background?: string;
  logo: { imageKey: string; width: number; height: number; idiom: string; scale: string };
}

export interface PreviewGroup {
  title: string;
  /** Path of the asset directory relative to Images.xcassets. */
  location: string;
  assets: PreviewAsset[];
  parallax?: PreviewParallax;
  swatches?: PreviewSwatch[];
  screens?: PreviewScreen[];
  /** Videos played from their files on disk, too large to embed. */
  videos?: { filename: string; href?: string; width: number; height: number; note: string }[];
}

export interface PreviewData {
  groups: PreviewGroup[];
  /** imageKey to data URI. Emitted once each, referenced by every user. */
  images: Map<string, string>;
  totals: { files: number; images: number };
}

interface ContentsImageEntry {
  filename?: string;
  idiom?: string;
  scale?: string;
  appearances?: { appearance: string; value: string }[];
}

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function listDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    // Sort on the name without its suffix, so "App Icon" precedes "App Icon - App
    // Store" instead of the "." vs " " byte order putting the App Store icon first.
    .sort((a, b) => basename(a, extname(a)).localeCompare(basename(b, extname(b))));
}

/** Where an asset directory lives, phrased the way it reads in Finder. */
function locationOf(dir: string, catalogRoot: string): string {
  const parent = relative(catalogRoot, dirname(dir));
  return parent ? `Images.xcassets/${parent}` : "Images.xcassets";
}

/** How to link files that sit outside the preview's own directory. */
export type OutsideLinkStyle = "relative" | "absolute";

/**
 * A copy of the config with every path rewritten for display.
 *
 * The page is a committed, shareable artifact, so it must not carry the
 * generating machine's home directory. Only the rendered copy is rewritten;
 * resolution itself still runs on real absolute paths.
 */
function displayConfig(
  config: TvOSImageCreatorConfig,
  previewDir: string,
  outside: OutsideLinkStyle,
): TvOSImageCreatorConfig {
  const show = (path: string): string => displayPath(path, previewDir, outside === "relative");
  const copy = JSON.parse(JSON.stringify(config)) as TvOSImageCreatorConfig;

  // An assembled icon lives in a scratch dir that is gone by the time anyone
  // reads the page, so the layer art it came from is what gets shown instead.
  copy.inputs.iconImage = copy.inputs.iconAssembledFrom ? "" : show(copy.inputs.iconImage);
  copy.inputs.iconAssembledFrom = copy.inputs.iconAssembledFrom?.map(show);
  copy.inputs.backgroundImage = show(copy.inputs.backgroundImage);
  if (copy.inputs.markImage) copy.inputs.markImage = show(copy.inputs.markImage);
  if (copy.inputs.iconDarkImage) copy.inputs.iconDarkImage = show(copy.inputs.iconDarkImage);
  if (copy.inputs.iconTintedImage) copy.inputs.iconTintedImage = show(copy.inputs.iconTintedImage);
  copy.output.directory = show(copy.output.directory);

  for (const stack of [copy.brandAssets.appIconSmall, copy.brandAssets.appIconLarge]) {
    for (const layer of ["front", "middle", "back"] as const) {
      const art = stack.layers[layer];
      if (art.imagePath) art.imagePath = show(art.imagePath);
    }
  }

  for (const shelf of [copy.brandAssets.topShelfImage, copy.brandAssets.topShelfImageWide]) {
    if (shelf.backgroundImage) shelf.backgroundImage = show(shelf.backgroundImage);
  }

  const logo = copy.splashScreen.logo;
  for (const art of [logo, ...Object.values(logo.idioms ?? {})]) {
    if (!art) continue;
    if (art.image) art.image = show(art.image);
    if (art.darkImage) art.darkImage = show(art.darkImage);
  }

  const store = copy.appStore;
  if (store.backgroundImage) store.backgroundImage = show(store.backgroundImage);
  if (store.centerImage) store.centerImage = show(store.centerImage);
  if (store.video.audio) store.video.audio = show(store.video.audio);
  for (const placement of [store.header, store.searchResults, store.universal, store.eventCard, store.eventDetails]) {
    for (const key of ["backgroundImage", "centerImage", "source", "video"] as const) {
      const path = placement[key];
      if (path) placement[key] = show(path);
    }
  }

  return copy;
}

/**
 * A link from preview.html to a real file on disk. Segments are encoded because
 * asset names contain spaces.
 *
 * Anything under the preview's own directory (the whole catalog, icon.png) is
 * always relative, so it survives the zip being extracted anywhere.
 *
 * Sources sit outside that directory, and the right link depends on where the
 * page ends up. Written straight into a directory, the page keeps its
 * neighbours, so a relative `../brand/icon.svg` stays correct for anyone who
 * clones the project and never leaks a local path. Packed into a zip, the page
 * is generated in a temp directory and the sources are not shipped with it, so
 * only an absolute path resolves, and only on the machine that generated it.
 *
 * Either way, a link that would spell out the home directory (an absolute path
 * under it, or a relative path that climbs out of a foreign output directory
 * and back down through it) is a username leak in a shareable artifact; those
 * render as plain text instead of a link (empty href; `linked()` degrades).
 */
function fileHref(target: string, previewDir: string, outside: OutsideLinkStyle): string {
  const rel = relative(previewDir, target);
  const inside = Boolean(rel) && !isUpward(rel);
  if (inside) return encodeHref(rel.split(sep).join("/"));

  const targetInHome = tildify(target) !== target;
  const previewInHome = tildify(previewDir) !== previewDir;
  const leaksHome = outside === "relative" ? targetInHome && !previewInHome : targetInHome;
  if (leaksHome) return "";

  const raw = outside === "relative" && rel ? rel : target;
  return encodeHref(raw.split(sep).join("/"));
}

/**
 * Encode each path segment separately.
 *
 * encodeURI leaves `#` and `?` alone, and both are legal in a filename: `#`
 * would start a fragment and `?` a query, truncating the link at that point.
 * Segment-wise encoding closes that, and keeps the separators intact. Asset
 * names are validated, but `filePrefix` is not, and input paths are whatever
 * directory the user keeps their art in.
 */
function encodeHref(posixPath: string): string {
  return posixPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function componentsToHex(components: Record<string, string>): string {
  const channel = (raw: string | undefined): string =>
    Math.round(Math.min(1, Math.max(0, Number(raw ?? 0))) * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return `#${channel(components.red)}${channel(components.green)}${channel(components.blue)}`;
}

/** Describe an appiconset/imageset entry in a few characters: "2x", "tv 1x", "dark". */
function describeEntry(entry: ContentsImageEntry): string | undefined {
  const appearance = entry.appearances?.find((a) => a.appearance === "luminosity")?.value;
  const parts = [
    entry.idiom && entry.idiom !== "universal" ? entry.idiom : undefined,
    entry.scale,
    appearance,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" ") : undefined;
}

class ImageTable {
  readonly entries = new Map<string, string>();
  private keys = new Map<string, string>();

  /** Encode a PNG once and return its stable key, plus its true dimensions. */
  async add(absolutePath: string): Promise<{ key: string; width: number; height: number; hasAlpha: boolean }> {
    const meta = await sharp(absolutePath).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    const hasAlpha = meta.hasAlpha ?? false;

    const existing = this.keys.get(absolutePath);
    if (existing) return { key: existing, width, height, hasAlpha };

    const thumbnail = await sharp(absolutePath)
      .resize({ width: THUMB_MAX_EDGE, height: THUMB_MAX_EDGE, fit: "inside", withoutEnlargement: true })
      .webp({ quality: THUMB_QUALITY, alphaQuality: 100 })
      .toBuffer();

    const key = `i${this.entries.size}`;
    this.entries.set(key, `data:image/webp;base64,${thumbnail.toString("base64")}`);
    this.keys.set(absolutePath, key);
    return { key, width, height, hasAlpha };
  }
}

/** Read one .imageset / .appiconset directory into preview assets, in Contents.json order. */
async function readImageSet(dir: string, table: ImageTable, previewDir: string, outside: OutsideLinkStyle): Promise<PreviewAsset[]> {
  const contents = readJson(join(dir, "Contents.json"));
  const entries = Array.isArray(contents?.images) ? (contents.images as ContentsImageEntry[]) : [];
  const assets: PreviewAsset[] = [];

  for (const entry of entries) {
    if (!entry.filename) continue;
    const filePath = join(dir, entry.filename);
    if (!existsSync(filePath)) continue;
    const { key, width, height, hasAlpha } = await table.add(filePath);
    assets.push({
      filename: entry.filename,
      width,
      height,
      imageKey: key,
      hasAlpha,
      note: describeEntry(entry),
      href: fileHref(filePath, previewDir, outside),
    });
  }

  return assets;
}

/** Stacking order: first painted is furthest back, matching the parallax DOM. */
const LAYER_STACK_ORDER = ["Back", "Middle", "Front"] as const;
/** Reading order for the contact sheet, matching how the docs describe the layers. */
const LAYER_READ_ORDER = ["Front", "Middle", "Back"] as const;

/**
 * Read a .imagestack: every layer PNG as a thumbnail, plus the largest matching
 * set of layers assembled into an interactive parallax stack.
 */
async function readImageStack(
  dir: string,
  table: ImageTable,
  catalogRoot: string,
  previewDir: string,
  outside: OutsideLinkStyle,
): Promise<PreviewGroup> {
  const assets: PreviewAsset[] = [];
  const byLayer = new Map<string, PreviewAsset[]>();

  for (const layerName of LAYER_READ_ORDER) {
    const imagesetDir = join(dir, `${layerName}.imagestacklayer`, "Content.imageset");
    if (!existsSync(imagesetDir)) continue;
    const layerAssets = await readImageSet(imagesetDir, table, previewDir, outside);
    for (const asset of layerAssets) {
      asset.note = [layerName, asset.note].filter(Boolean).join(" ");
    }
    byLayer.set(layerName, layerAssets);
    assets.push(...layerAssets);
  }

  // Assemble the parallax from the largest layer set every layer can supply.
  let parallax: PreviewParallax | undefined;
  const largest = [...(byLayer.get("Front") ?? [])].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (largest) {
    const layers: { name: string; imageKey: string }[] = [];
    for (const layerName of LAYER_STACK_ORDER) {
      const match = (byLayer.get(layerName) ?? []).find(
        (asset) => asset.width === largest.width && asset.height === largest.height,
      );
      if (match) layers.push({ name: layerName, imageKey: match.imageKey });
    }
    if (layers.length > 1) {
      parallax = {
        label: `${largest.width} x ${largest.height}`,
        width: largest.width,
        height: largest.height,
        layers,
      };
    }
  }

  return {
    title: basename(dir),
    location: locationOf(dir, catalogRoot),
    assets,
    parallax,
  };
}

function readColorSet(dir: string, catalogRoot: string): PreviewGroup {
  const contents = readJson(join(dir, "Contents.json"));
  const colors = Array.isArray(contents?.colors) ? (contents.colors as Record<string, never>[]) : [];
  const swatches: PreviewSwatch[] = [];

  for (const entry of colors) {
    const color = entry.color as { components?: Record<string, string> } | undefined;
    if (!color?.components) continue;
    const appearances = entry.appearances as { appearance: string; value: string }[] | undefined;
    swatches.push({
      hex: componentsToHex(color.components),
      idiom: (entry.idiom as string | undefined) ?? "universal",
      appearance: appearances?.find((a) => a.appearance === "luminosity")?.value ?? "light",
    });
  }

  return {
    title: basename(dir),
    location: locationOf(dir, catalogRoot),
    assets: [],
    swatches,
  };
}

/**
 * Walk the catalog that was actually written, rather than re-deriving filenames
 * from config. Disabled assets, renamed bundles, and custom scales are all
 * reflected automatically.
 */
async function collectCatalog(
  xcassetsDir: string,
  table: ImageTable,
  previewDir: string,
  outside: OutsideLinkStyle,
): Promise<PreviewGroup[]> {
  const stacks: PreviewGroup[] = [];
  const brandImageSets: PreviewGroup[] = [];
  const appIconSets: PreviewGroup[] = [];
  const imageSets: PreviewGroup[] = [];
  const colorSets: PreviewGroup[] = [];

  for (const name of listDirs(xcassetsDir)) {
    const dir = join(xcassetsDir, name);
    const suffix = extname(name);

    if (suffix === ".brandassets") {
      for (const child of listDirs(dir)) {
        const childDir = join(dir, child);
        const childSuffix = extname(child);
        if (childSuffix === ".imagestack") {
          stacks.push(await readImageStack(childDir, table, xcassetsDir, previewDir, outside));
        } else if (childSuffix === ".imageset") {
          brandImageSets.push({
            title: child,
            location: locationOf(childDir, xcassetsDir),
            assets: await readImageSet(childDir, table, previewDir, outside),
          });
        }
      }
    } else if (suffix === ".appiconset") {
      appIconSets.push({
        title: name,
        location: locationOf(dir, xcassetsDir),
        assets: await readImageSet(dir, table, previewDir, outside),
      });
    } else if (suffix === ".imageset") {
      imageSets.push({
        title: name,
        location: locationOf(dir, xcassetsDir),
        assets: await readImageSet(dir, table, previewDir, outside),
      });
    } else if (suffix === ".colorset") {
      colorSets.push(readColorSet(dir, xcassetsDir));
    }
  }

  return [...stacks, ...brandImageSets, ...appIconSets, ...imageSets, ...colorSets];
}

/** Screens from Xcode's simulator profiles (main-screen width, height, scale), in points. */
const SPLASH_SCREENS = [
  { device: "iPhone 17 Pro Max", idiom: "iphone", width: 440, height: 956 },
  { device: "iPad Pro 13-inch (M5)", idiom: "ipad", width: 1032, height: 1376 },
  { device: "Apple TV", idiom: "tv", width: 1920, height: 1080 },
] as const;

type Appearance = "light" | "dark";

function appearanceOf(entry: { appearances?: { appearance: string; value: string }[] }): Appearance {
  return entry.appearances?.some((a) => a.appearance === "luminosity" && a.value === "dark") ? "dark" : "light";
}

/** The device's own entries when it has any, else universal; a dark lookup falls back to light, as the catalog does. */
function pickForDevice<T extends { idiom?: string; appearances?: { appearance: string; value: string }[] }>(
  entries: T[],
  idiom: string,
  appearance: Appearance,
): T[] {
  for (const candidate of [idiom, "universal"]) {
    const own = entries.filter((entry) => (entry.idiom ?? "universal") === candidate);
    if (own.length === 0) continue;
    const matching = own.filter((entry) => appearanceOf(entry) === appearance);
    return matching.length > 0 ? matching : own.filter((entry) => appearanceOf(entry) === "light");
  }
  return [];
}

/**
 * The splash logo on each device's screen, read from the catalog on disk: the
 * entry the device would load at its largest scale, centred on the splash color.
 */
async function splashScreens(
  xcassetsDir: string,
  config: TvOSImageCreatorConfig,
  table: ImageTable,
): Promise<PreviewScreen[]> {
  const logoDir = join(xcassetsDir, `${config.splashScreen.logo.name}.imageset`);
  const logoContents = readJson(join(logoDir, "Contents.json"));
  const images = Array.isArray(logoContents?.images) ? (logoContents.images as ContentsImageEntry[]) : [];
  const colorContents = readJson(join(xcassetsDir, `${config.splashScreen.background.name}.colorset`, "Contents.json"));
  const colors = Array.isArray(colorContents?.colors)
    ? (colorContents.colors as { idiom?: string; appearances?: { appearance: string; value: string }[]; color?: { components?: Record<string, string> } }[])
    : [];
  const screens: PreviewScreen[] = [];
  for (const screen of SPLASH_SCREENS) {
    for (const appearance of ["light", "dark"] as Appearance[]) {
      const sharpest = pickForDevice(images.filter((entry) => entry.filename && entry.scale), screen.idiom, appearance)
        .sort((a, b) => scaleMultiplier(b.scale as string) - scaleMultiplier(a.scale as string))[0];
      if (!sharpest?.filename) continue;
      const path = join(logoDir, sharpest.filename);
      if (!existsSync(path)) continue;

      const { key, width, height } = await table.add(path);
      const scale = scaleMultiplier(sharpest.scale as string);
      const color = pickForDevice(colors, screen.idiom, appearance)[0]?.color?.components;
      const background = color ? componentsToHex(color) : undefined;
      // A dark screen that looks like the light one adds nothing.
      const light = screens[screens.length - 1];
      if (appearance === "dark" && light?.device === screen.device && light.logo.imageKey === key && light.background === background) {
        continue;
      }
      screens.push({
        device: screen.device,
        appearance,
        width: screen.width,
        height: screen.height,
        background,
        logo: { imageKey: key, width: width / scale, height: height / scale, idiom: sharpest.idiom ?? "universal", scale: sharpest.scale as string },
      });
    }
  }
  return screens;
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const child = join(dir, entry.name);
    total += entry.isDirectory() ? countFiles(child) : 1;
  }
  return total;
}

export interface PreviewInput {
  /** What this file is used for, e.g. "icon" or "layer front". */
  role: string;
  filename: string;
  width: number;
  height: number;
  imageKey: string;
  hasAlpha: boolean;
  /** True for SVG sources, which rasterize per output size rather than upscaling. */
  vector: boolean;
  /** Link to the source file on disk. */
  href?: string;
}

interface InputCandidate {
  role: string;
  path?: string;
  /** Written to a scratch dir this run deletes, so a link to it would dangle. */
  ephemeral?: boolean;
}

/**
 * Every source file the run reads, in the order they matter. Layer art is
 * deduplicated: the same file applied to both imagestacks is one input.
 *
 * A supplied icon leads the list. An assembled one is a product of the layer
 * art, not a source, so it follows the layers it was built from.
 */
async function collectInputs(
  config: TvOSImageCreatorConfig,
  table: ImageTable,
  previewDir: string,
  outside: OutsideLinkStyle,
): Promise<PreviewInput[]> {
  const assembled = Boolean(config.inputs.iconAssembledFrom);

  const icon: InputCandidate = {
    role: assembled ? "icon (assembled)" : "icon",
    path: config.inputs.iconImage,
    ephemeral: assembled,
  };

  const layers: InputCandidate[] = [];
  for (const stack of [config.brandAssets.appIconSmall, config.brandAssets.appIconLarge]) {
    for (const layer of ["front", "middle", "back"] as const) {
      layers.push({ role: `layer ${layer}`, path: stack.layers[layer].imagePath });
    }
  }

  const logo = config.splashScreen.logo;
  const splash: InputCandidate[] = [
    { role: "splash", path: logo.image },
    { role: "splash dark", path: logo.darkImage },
    ...Object.entries(logo.idioms ?? {}).flatMap(([idiom, entry]) => [
      { role: `splash ${idiom}`, path: entry?.image },
      { role: `splash ${idiom} dark`, path: entry?.darkImage },
    ]),
  ];

  const rest: InputCandidate[] = [
    { role: "mark", path: config.inputs.markImage },
    { role: "background", path: config.inputs.backgroundImage },
    { role: "top shelf background", path: config.brandAssets.topShelfImage.backgroundImage },
    { role: "top shelf wide background", path: config.brandAssets.topShelfImageWide.backgroundImage },
    { role: "icon dark", path: config.inputs.iconDarkImage },
    { role: "icon tinted", path: config.inputs.iconTintedImage },
    ...(logo.enabled ? splash : []),
  ];

  const candidates = assembled ? [...layers, icon, ...rest] : [icon, ...rest, ...layers];

  const inputs: PreviewInput[] = [];
  const seen = new Set<string>();
  for (const { role, path, ephemeral } of candidates) {
    if (!path || seen.has(path) || !existsSync(path)) continue;
    seen.add(path);
    const { key, width, height, hasAlpha } = await table.add(path);
    inputs.push({
      role,
      filename: basename(path),
      width,
      height,
      imageKey: key,
      hasAlpha,
      vector: extname(path).toLowerCase() === ".svg",
      href: ephemeral ? undefined : fileHref(path, previewDir, outside),
    });
  }
  return inputs;
}

export interface GeneratePreviewOptions {
  xcassetsDir: string;
  outputPath: string;
  config: TvOSImageCreatorConfig;
  platforms: string[];
  standaloneIconPath?: string;
  /** Directory holding the App Store creative assets, when the run wrote them. */
  appStoreDir?: string;
  toolVersion?: string;
  /** The command line that produced this run, shown verbatim on the page. */
  command?: string;
  /** Config file the run read, if any. */
  configPath?: string;
  /**
   * How to link source files, which sit outside the preview's directory.
   * "relative" suits directory output, where the page keeps its neighbours.
   * Defaults to "absolute", correct for zip output built in a temp directory.
   */
  outsideLinks?: OutsideLinkStyle;
  /** Injected in tests to keep output deterministic. */
  generatedAt?: string;
}

/**
 * Write a single self-contained preview.html contact sheet of everything the
 * run produced. Every image is embedded as a data URI, so the page works from
 * inside the zip with no network access and no sibling files.
 */
export async function generatePreview(options: GeneratePreviewOptions): Promise<void> {
  const table = new ImageTable();
  const previewDir = dirname(options.outputPath);
  const outside = options.outsideLinks ?? "absolute";
  // Inputs first, so a source that is also an output is embedded once and shared.
  const inputs = await collectInputs(options.config, table, previewDir, outside);
  const groups = await collectCatalog(options.xcassetsDir, table, previewDir, outside);
  const logoGroup = groups.find(
    (group) => group.title === `${options.config.splashScreen.logo.name}.imageset` && group.location === "Images.xcassets",
  );
  if (logoGroup) logoGroup.screens = await splashScreens(options.xcassetsDir, options.config, table);

  if (options.standaloneIconPath && existsSync(options.standaloneIconPath)) {
    const { key, width, height, hasAlpha } = await table.add(options.standaloneIconPath);
    groups.push({
      title: basename(options.standaloneIconPath),
      location: "alongside Images.xcassets",
      assets: [
        {
          filename: basename(options.standaloneIconPath),
          width,
          height,
          imageKey: key,
          hasAlpha,
          href: fileHref(options.standaloneIconPath, previewDir, outside),
        },
      ],
    });
  }

  const storeAssets: PreviewAsset[] = [];
  for (const asset of options.appStoreDir ? APP_STORE_ASSETS : []) {
    const path = join(options.appStoreDir as string, asset.filename);
    if (!existsSync(path)) continue;
    const { key, width, height, hasAlpha } = await table.add(path);
    storeAssets.push({
      filename: asset.filename,
      width,
      height,
      imageKey: key,
      hasAlpha,
      note: asset.title,
      href: fileHref(path, previewDir, outside),
      safeArea: asset.safeArea && {
        left: asset.safeArea.x / asset.width,
        top: asset.safeArea.y / asset.height,
        width: asset.safeArea.width / asset.width,
        height: asset.safeArea.height / asset.height,
      },
    });
  }
  const storeVideos: NonNullable<PreviewGroup["videos"]> = [];
  for (const asset of options.appStoreDir ? APP_STORE_ASSETS : []) {
    for (const extension of [".mp4", ".mov"]) {
      const path = join(options.appStoreDir as string, `${asset.video}${extension}`);
      if (!asset.video || !existsSync(path)) continue;
      const megabytes = (statSync(path).size / (1024 * 1024)).toFixed(1);
      const size = placementVideoSize(asset, options.config, extension === ".mov" ? "prores" : options.config.appStore.video.codec);
      storeVideos.push({
        filename: basename(path),
        href: fileHref(path, previewDir, outside),
        width: size.width,
        height: size.height,
        note: `${asset.title}, ${megabytes} MB`,
      });
    }
  }
  if (storeAssets.length > 0) {
    groups.push({
      title: "App Store creative assets",
      location: `${basename(options.appStoreDir as string)}/ alongside Images.xcassets`,
      assets: storeAssets,
      videos: storeVideos,
    });
  }

  const catalogFiles = countFiles(options.xcassetsDir);
  const extras =
    (options.standaloneIconPath && existsSync(options.standaloneIconPath) ? 1 : 0) +
    storeAssets.length +
    storeVideos.length +
    1; // + preview.html

  const html = renderPreviewHtml({
    groups,
    inputs,
    images: table.entries,
    config: displayConfig(options.config, previewDir, outside),
    platforms: options.platforms,
    toolVersion: options.toolVersion,
    command: options.command,
    configPath: options.configPath
      ? displayPath(options.configPath, previewDir, outside === "relative")
      : undefined,
    generatedAt: options.generatedAt ?? new Date().toISOString().replace("T", " ").slice(0, 19),
    totals: {
      files: catalogFiles + extras,
      images: table.entries.size,
    },
  });

  safeWriteFile(options.outputPath, Buffer.from(html, "utf-8"));
}
