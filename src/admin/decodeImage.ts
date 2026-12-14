import { imageSize } from "image-size";
import { kindOf, readHead, sniffFormat, tiffTags, type FileKind } from "../sniff.ts";

export { fileKind, kindOf, sniffFormat, type FileKind } from "../sniff.ts";

// Opens a picture in any format the browser or ImageMagick can read: phone
// photos (HEIC), camera RAW, TIFF and Photoshop files, JPEG XL and 2000, SVG,
// PDF and Illustrator files. The browser decodes what it can itself (fast, and
// colour-managed); ImageMagick (WebAssembly, ~16 MB, loaded on first use) and
// PDF.js open the rest. Both are optional peer dependencies of this package.

export interface DecodedImage {
  // Upright (EXIF, RAW and HEIF orientation applied), sRGB, 8-bit.
  bitmap: ImageBitmap;
  width: number;
  height: number;
  // Some pixel is not fully opaque.
  alpha: boolean;
  // Decoded smaller than the file's own pixel size.
  reduced: boolean;
  // What the file turned out to be: "jpeg", "heic", "tiff", "dng", "psd",
  // "pdf", "svg", … (see sniffFormat).
  format: string;
}

// URLs the site serves, for example from Vite `?url` imports:
//   import magickWasm from "@imagemagick/magick-wasm/magick.wasm?url";
//   import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
export interface DecoderAssets {
  magickWasm: string | URL;
  pdfWorker: string | URL;
}

type Magick = typeof import("@imagemagick/magick-wasm");
type MagickImage = import("@imagemagick/magick-wasm").IMagickImage;
type MagickFormat = import("@imagemagick/magick-wasm").MagickFormat;
type Progress = (text: string) => void;
type Decoded = Omit<DecodedImage, "width" | "height" | "format">;

// Decoded pictures stay under ~40 megapixels, but keep 3840 pixels of width
// when the source has them, and no side over 16384 pixels.
const MAX_PIXELS = 40_000_000;
const MIN_WIDTH = 3840;
const MAX_SIDE = 16384;
// SVG and PDF pages are drawn with this long side, within ~16 megapixels.
const VECTOR_SIDE = 4000;
const VECTOR_PIXELS = 16_000_000;

// Formats a browser may open itself (Safari also opens HEIC, TIFF, JPEG XL),
// with the type the browser expects: files often come with a wrong one.
const NATIVE: Record<string, string> = {
  jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
  ico: "image/x-icon", cur: "image/x-icon", avif: "image/avif", heic: "image/heic",
  heif: "image/heif", tiff: "image/tiff", jxl: "image/jxl",
};
// Formats without transparency, so there's no need to look for it.
const OPAQUE = new Set(["jpeg", "jng"]);
// Camera RAW formats: LibRaw, through ImageMagick's DNG reader.
const RAW = new Set([
  "dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2", "rwl", "raf", "pef",
  "srw", "3fr", "fff", "erf", "kdc", "dcr", "dcs", "k25", "mos", "mef", "iiq", "mrw", "x3f", "raw",
  "cap", "eip", "gpr",
]);
// ImageMagick's name for each format it reads for us.
const MAGICK_FORMAT: Record<string, string> = {
  jpeg: "JPEG", png: "PNG", gif: "GIF", webp: "WEBP", bmp: "BMP", ico: "ICO", cur: "CUR",
  avif: "AVIF", heic: "HEIC", heif: "HEIC", tiff: "TIFF", jxl: "JXL", jp2: "JP2", j2k: "J2K",
  psd: "PSD", psb: "PSB", exr: "EXR", hdr: "HDR", tga: "TGA", pcx: "PCX", dds: "DDS", qoi: "QOI",
  xcf: "XCF", mng: "MNG", jng: "JNG", sun: "SUN", fits: "FITS", dpx: "DPX", cin: "CIN", sgi: "SGI",
  pnm: "PNM", pfm: "PFM", pict: "PICT", wbmp: "WBMP",
};
// Drawings ImageMagick could only open with Ghostscript or other helpers it
// doesn't have in the browser.
const VECTOR_ONLY = new Set(["eps", "ps", "wmf", "emf"]);
// Neither the browsers nor ImageMagick and LibRaw open these.
const UNSUPPORTED = new Set([...VECTOR_ONLY, "jxr", "icns", "x3f"]);
const LABEL: Record<string, string> = {
  jpeg: "JPEG", png: "PNG", gif: "GIF", webp: "WebP", bmp: "BMP", ico: "icon", cur: "cursor",
  avif: "AVIF", heic: "HEIC", heif: "HEIF", tiff: "TIFF", jxl: "JPEG XL", jp2: "JPEG 2000",
  j2k: "JPEG 2000", psd: "Photoshop file", psb: "Photoshop file", exr: "OpenEXR",
  hdr: "Radiance HDR", xcf: "GIMP file", svg: "SVG", svgz: "SVG", pdf: "PDF", ai: "Illustrator file",
};
const label = (format: string) => LABEL[format] ?? (RAW.has(format) ? "camera RAW" : format.toUpperCase());

// LittleCMS's built-in sRGB profile (cmsCreate_sRGBProfile, "No copyright,
// use freely"): the target when converting embedded ICC profiles.
const SRGB_ICC =
  "AAACTGxjbXMEQAAAbW50clJHQiBYWVogB+oADAAOABIALAAiYWNzcEFQUEwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPbWAAEAAAAA0y1sY21zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAALZGVzYwAAAQgAAAA2Y3BydAAAAUAAAABMd3RwdAAAAYwAAAAUY2hhZAAAAaAAAAAsclhZWgAAAcwAAAAUYlhZWgAAAeAAAAAUZ1hZWgAAAfQAAAAUclRSQwAAAggAAAAgZ1RSQwAAAggAAAAgYlRSQwAAAggAAAAgY2hybQAAAigAAAAkbWx1YwAAAAAAAAABAAAADGVuVVMAAAAaAAAAHABzAFIARwBCACAAYgB1AGkAbAB0AC0AaQBuAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAADAAAAAcAE4AbwAgAGMAbwBwAHkAcgBpAGcAaAB0ACwAIAB1AHMAZQAgAGYAcgBlAGUAbAB5WFlaIAAAAAAAAPbWAAEAAAAA0y1zZjMyAAAAAAABDEIAAAXe///zJQAAB5MAAP2Q///7of///aIAAAPcAADAblhZWiAAAAAAAABvoAAAOPUAAAOQWFlaIAAAAAAAACSfAAAPhAAAtsNYWVogAAAAAAAAYpcAALeHAAAY2XBhcmEAAAAAAAMAAAACZmYAAPKnAAANWQAAE9AAAApbY2hybQAAAAAAAwAAAACj1wAAVHsAAEzNAACZmgAAJmYAAA9c";

// The messages, each naming the file and saying what to do.
const fail = {
  notPicture: (name: string, kind: FileKind) =>
    kind === "audio"
      ? `${name} is a sound file, not a picture.`
      : kind === "video"
        ? `${name} is a video, not a picture.`
        : `${name} isn't a picture.`,
  unsupported: (name: string, format: string) =>
    VECTOR_ONLY.has(format)
      ? `${name}: this kind of file can't be opened in the browser. Export it as PDF, TIFF or JPEG and try again.`
      : `${name}: this kind of file can't be opened in the browser. Export it as TIFF or JPEG and try again.`,
  broken: (name: string) =>
    `${name} couldn't be opened; it may be damaged or incomplete. Export it again and try again.`,
  empty: (name: string) => `${name} is empty. Choose the file again.`,
  password: (name: string) =>
    `${name} is protected with a password. Save a copy without the password and try again.`,
  loading: (name: string) =>
    `${name}: the converter for this kind of file couldn't be loaded. Check your connection and try again.`,
};
class DecodeError extends Error {}

// The size to decode to (see MAX_PIXELS).
function fit(width: number, height: number) {
  let scale = Math.min(1, Math.sqrt(MAX_PIXELS / (width * height)));
  scale = Math.max(scale, Math.min(1, MIN_WIDTH / width));
  scale = Math.min(scale, MAX_SIDE / width, MAX_SIDE / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Lets the page show a progress message before ImageMagick blocks it.
const paint = () => new Promise((resolve) => setTimeout(resolve, 30));

function canvas(width: number, height: number) {
  const element = document.createElement("canvas");
  element.width = width;
  element.height = height;
  const context = element.getContext("2d");
  if (!context) throw new Error("Your browser could not prepare the picture.");
  return { element, context };
}

// Whether some pixel is see-through, from a copy at most 512 pixels across.
function transparent(source: CanvasImageSource, width: number, height: number) {
  const scale = Math.min(1, 512 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const { element, context } = canvas(w, h);
  context.drawImage(source, 0, 0, w, h);
  const data = context.getImageData(0, 0, w, h).data;
  element.width = element.height = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

// Turns a bitmap upright for an EXIF orientation (2-8).
async function orient(bitmap: ImageBitmap, orientation: number) {
  if (orientation < 2 || orientation > 8) return bitmap;
  const swap = orientation >= 5;
  const w = swap ? bitmap.height : bitmap.width;
  const h = swap ? bitmap.width : bitmap.height;
  const { element, context } = canvas(w, h);
  // The transform that maps the stored picture onto the upright one.
  const transforms: Record<number, [number, number, number, number, number, number]> = {
    2: [-1, 0, 0, 1, w, 0],
    3: [-1, 0, 0, -1, w, h],
    4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, w, 0],
    7: [0, -1, -1, 0, w, h],
    8: [0, -1, 1, 0, 0, h],
  };
  context.setTransform(...transforms[orientation]);
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const upright = await createImageBitmap(element);
  element.width = element.height = 0;
  return upright;
}

// Whether createImageBitmap applies EXIF orientation (all current browsers
// should): tested once with a 2x1 JPEG that says "rotate 90°".
let orientsItself: Promise<boolean> | undefined;
function browserOrients() {
  orientsItself ??= (async () => {
    try {
      const { element } = canvas(2, 1);
      const blob = await new Promise<Blob | null>((resolve) => element.toBlob(resolve, "image/jpeg"));
      if (!blob) return true;
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      // APP1 "Exif": a big-endian TIFF header and one entry, Orientation = 6.
      const exif = [0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1];
      const entry = [0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0];
      const bytes = new Uint8Array([0xff, 0xd8, ...exif, ...entry, ...jpeg.subarray(2)]);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      const turned = bitmap.width === 1;
      bitmap.close();
      return turned;
    } catch {
      return true;
    }
  })();
  return orientsItself;
}

// A JPEG's size, colour channels and EXIF orientation, from its header;
// `components` stays 0 when the frame header lies beyond the bytes given.
export function jpegInfo(bytes: Uint8Array) {
  const info = { width: 0, height: 0, components: 0, orientation: 1 };
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) break;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    if (marker === 0xe1 && String.fromCharCode(...bytes.subarray(at + 4, at + 8)) === "Exif") {
      const tiff = bytes.subarray(at + 10, at + 2 + length);
      const orientation = tiffTags(tiff)?.get(0x0112);
      if (orientation) info.orientation = orientation;
    }
    // Start of frame (not DHT, JPG or DAC, which share the range).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      info.height = (bytes[at + 5] << 8) | bytes[at + 6];
      info.width = (bytes[at + 7] << 8) | bytes[at + 8];
      info.components = bytes[at + 9];
      break;
    }
    at += 2 + length;
  }
  return info;
}

// CMYK JPEGs go to ImageMagick, which converts them with their ICC profile
// in every browser. Their profiles are large (often over 500 KB, ahead of
// the frame header), so read on until the header when needed.
async function cmyk(file: Blob, head: Uint8Array) {
  let { components } = jpegInfo(head);
  if (!components && file.size > head.length)
    components = jpegInfo(new Uint8Array(await file.slice(0, 8 << 20).arrayBuffer())).components;
  return components === 4;
}

// Whether a PNG can have transparency: an alpha channel or a tRNS chunk.
function pngMayHaveAlpha(head: Uint8Array) {
  if (head[25] === 4 || head[25] === 6) return true;
  for (let at = 8; at + 8 <= head.length; ) {
    const length = ((head[at] << 24) | (head[at + 1] << 16) | (head[at + 2] << 8) | head[at + 3]) >>> 0;
    const type = String.fromCharCode(...head.subarray(at + 4, at + 8));
    if (type === "tRNS") return true;
    if (type === "IDAT") return false;
    at += 12 + length;
  }
  return true;
}

// The browser's own decoder: null when it can't open the file.
async function native(file: Blob, format: string, head: Uint8Array): Promise<Decoded | null> {
  if (file.type !== NATIVE[format]) file = new Blob([file], { type: NATIVE[format] });
  let bitmap: ImageBitmap | undefined;
  let reduced = false;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    // Very large pictures can fail at full size: try a smaller copy, if the
    // header says how large the picture is.
    let size: { width?: number; height?: number; orientation?: number } | undefined;
    try {
      size = imageSize(head);
    } catch {}
    if (!size?.width || !size.height) return null;
    const turned = (size.orientation ?? 1) >= 5;
    const width = turned ? size.height : size.width;
    const target = fit(width, turned ? size.width : size.height);
    if (target.width >= width) return null;
    try {
      bitmap = await createImageBitmap(file, { resizeWidth: target.width, resizeQuality: "high" });
      reduced = true;
    } catch {
      return null;
    }
  }
  // Older engines leave EXIF orientation to the page.
  const orientation =
    format === "jpeg" ? jpegInfo(head).orientation : format === "tiff" ? (tiffTags(head)?.get(274) ?? 1) : 1;
  if (orientation > 1 && !(await browserOrients())) bitmap = await orient(bitmap, orientation);
  const alpha =
    !OPAQUE.has(format) &&
    (format !== "png" || pngMayHaveAlpha(head)) &&
    transparent(bitmap, bitmap.width, bitmap.height);
  return { bitmap, alpha, reduced };
}

// The width, height and viewBox of an SVG's root, in CSS pixels.
const UNITS: Record<string, number> = { "": 1, px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, em: 16, ex: 8 };
function svgLength(value: string | null) {
  const match = /^\s*([\d.]+(?:e[-+]?\d+)?)\s*([a-z]*)\s*$/i.exec(value ?? "");
  const unit = UNITS[match?.[2].toLowerCase() ?? "%"];
  const length = match && unit ? Number(match[1]) * unit : NaN;
  return length > 0 && Number.isFinite(length) ? length : null;
}

async function decodeSvg(file: Blob, format: string): Promise<Decoded> {
  const text =
    format === "svgz"
      ? await new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).text()
      : await file.text();
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const svg = doc.documentElement;
  if (svg.localName !== "svg" || doc.getElementsByTagName("parsererror").length)
    throw new Error("Not an SVG");
  const box = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const hasBox = box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0;
  let width = svgLength(svg.getAttribute("width"));
  let height = svgLength(svg.getAttribute("height"));
  const ratio = hasBox ? box[2] / box[3] : width && height ? width / height : 2;
  width ??= height ? height * ratio : hasBox ? box[2] : 300;
  height ??= width / ratio;
  // Without a viewBox the drawing wouldn't scale with the new size.
  if (!hasBox) svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const scale = Math.min(VECTOR_SIDE / Math.max(width, height), Math.sqrt(VECTOR_PIXELS / (width * height)));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  svg.setAttribute("width", String(w));
  svg.setAttribute("height", String(h));
  const url = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(doc)], { type: "image/svg+xml" }),
  );
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = url;
    });
    await image.decode().catch(() => {});
    const { element, context } = canvas(w, h);
    context.drawImage(image, 0, 0, w, h);
    const bitmap = await createImageBitmap(element);
    const alpha = transparent(element, w, h);
    element.width = element.height = 0;
    return { bitmap, alpha, reduced: false };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createImageDecoder(assets: DecoderAssets) {
  const href = (url: string | URL) => new URL(url, document.baseURI);
  let magick: Promise<{ module: Magick; srgb: InstanceType<Magick["ColorProfile"]> }> | undefined;
  const loadMagick = () =>
    (magick ??= (async () => {
      const module = await import("@imagemagick/magick-wasm");
      await module.initializeImageMagick(href(assets.magickWasm));
      const profile = Uint8Array.from(atob(SRGB_ICC), (c) => c.charCodeAt(0));
      return { module, srgb: new module.ColorProfile(profile) };
    })().catch((error) => {
      magick = undefined;
      throw error;
    }));
  let pdfjs: Promise<typeof import("pdfjs-dist")> | undefined;
  const loadPdf = () =>
    (pdfjs ??= (async () => {
      const module = await import("pdfjs-dist");
      module.GlobalWorkerOptions.workerSrc = href(assets.pdfWorker).href;
      return module;
    })().catch((error) => {
      pdfjs = undefined;
      throw error;
    }));

  // Page 1 of a PDF (or Illustrator file), on white.
  async function decodePdf(file: Blob, name: string): Promise<Decoded> {
    let module: typeof import("pdfjs-dist");
    try {
      module = await loadPdf();
    } catch {
      throw new DecodeError(fail.loading(name));
    }
    const task = module.getDocument({ data: new Uint8Array(await file.arrayBuffer()), verbosity: 0 });
    try {
      const pdf = await task.promise.catch((error: Error) => {
        throw error?.name === "PasswordException" ? new DecodeError(fail.password(name)) : error;
      });
      const page = await pdf.getPage(1);
      const size = page.getViewport({ scale: 1 });
      const scale = Math.min(
        VECTOR_SIDE / Math.max(size.width, size.height),
        Math.sqrt(VECTOR_PIXELS / (size.width * size.height)),
      );
      const viewport = page.getViewport({ scale });
      const { element, context } = canvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, element.width, element.height);
      await page.render({ canvas: element, viewport, background: "#fff" }).promise;
      const bitmap = await createImageBitmap(element);
      element.width = element.height = 0;
      return { bitmap, alpha: false, reduced: false };
    } finally {
      await task.destroy();
    }
  }

  // Converts to sRGB: through the embedded ICC profile when there is one
  // (CMYK, Adobe RGB, ProPhoto, Display P3…), else from ImageMagick's own
  // idea of the colour space (CMYK, linear RGB, Lab…).
  function toSrgb({ module, srgb }: Awaited<ReturnType<typeof loadMagick>>, image: MagickImage) {
    const profile = image.getColorProfile();
    if (profile && !/\bsRGB\b/.test(profile.description ?? "")) {
      try {
        image.transformColorSpace(srgb);
      } catch {}
    }
    if (image.colorSpace !== module.ColorSpace.sRGB) image.colorSpace = module.ColorSpace.sRGB;
  }

  // Reads a picture with ImageMagick: the first frame or page (for
  // Photoshop files the flattened composite), upright, sRGB, 8-bit, shrunk
  // in ImageMagick when it's huge.
  async function decodeWithMagick(
    name: string,
    bytes: Uint8Array,
    format: string,
    defines: Record<string, string> = {},
  ): Promise<Decoded> {
    const loaded = await loadMagick().catch(() => {
      throw new DecodeError(fail.loading(name));
    });
    const { module } = loaded;
    const settings = new module.MagickReadSettings({ frameIndex: 0, frameCount: 1 });
    const magickFormat = RAW.has(format) ? "DNG" : MAGICK_FORMAT[format];
    if (magickFormat) settings.format = magickFormat as MagickFormat;
    for (const [key, value] of Object.entries(defines)) settings.setDefine(key, value);
    const { data, width, height, reduced, hasAlpha } = module.ImageMagick.read(bytes, settings, (image) => {
      const turned = image.orientation >= module.Orientation.LeftTop;
      const width = turned ? image.height : image.width;
      const height = turned ? image.width : image.height;
      const target = fit(width, height);
      const reduced = target.width < width;
      if (reduced) {
        const geometry = new module.MagickGeometry(turned ? target.height : target.width, turned ? target.width : target.height);
        geometry.ignoreAspectRatio = true;
        image.resize(geometry, module.FilterType.Triangle);
      }
      image.autoOrient();
      toSrgb(loaded, image);
      const data = image.getPixels((pixels) => pixels.toByteArray(0, 0, image.width, image.height, "RGBA"));
      if (!data) throw new Error("No pixels");
      return { data, width: image.width, height: image.height, reduced, hasAlpha: image.hasAlpha };
    });
    let alpha = false;
    if (hasAlpha)
      for (let i = 3; i < data.length; i += 4)
        if (data[i] < 255) {
          alpha = true;
          break;
        }
    const pixels = new ImageData(new Uint8ClampedArray(data.buffer as ArrayBuffer, data.byteOffset, data.length), width, height);
    return { bitmap: await createImageBitmap(pixels), alpha, reduced };
  }

  // Camera RAW: the camera's own full-size preview when it has one (a JPEG
  // the browser opens in a moment), else LibRaw develops the sensor data.
  async function decodeRaw(name: string, bytes: Uint8Array, format: string, progress: Progress) {
    const loaded = await loadMagick().catch(() => {
      throw new DecodeError(fail.loading(name));
    });
    const { module } = loaded;
    let raw: { width: number; height: number; orientation: number; preview?: Uint8Array } | undefined;
    const info = module.MagickImage.create();
    try {
      const settings = new module.MagickReadSettings({ format: module.MagickFormat.Dng });
      settings.setDefine("dng:read-thumbnail", "true");
      info.ping(bytes, settings);
      // A copy: profile data is a view into ImageMagick's memory.
      const preview =
        info.getAttribute("dng:thumbnail.type") === "jpeg" ? info.getProfile("dng:thumbnail")?.data.slice() : undefined;
      raw = { width: info.width, height: info.height, orientation: info.orientation, preview };
    } catch {
      // Not something LibRaw knows: the full read below says so.
    } finally {
      info.dispose();
    }
    if (raw?.preview) {
      try {
        let bitmap = await createImageBitmap(new Blob([raw.preview as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }));
        const own = jpegInfo(raw.preview).orientation;
        if (own > 1 && !(await browserOrients())) bitmap = await orient(bitmap, own);
        else if (own === 1) bitmap = await orient(bitmap, raw.orientation);
        const turned = raw.orientation >= 5;
        const width = turned ? raw.height : raw.width;
        if (bitmap.width >= Math.min(MIN_WIDTH, width) * 0.95) {
          const reduced = bitmap.width * bitmap.height < raw.width * raw.height * 0.95;
          return { bitmap, alpha: false, reduced };
        }
        bitmap.close();
      } catch {}
    }
    progress("Opening camera RAW (this can take a while)…");
    await paint();
    // PPG demosaicing: well over twice as fast as the default (AHD), and the
    // difference doesn't survive the display sizes.
    return decodeWithMagick(name, bytes, format, { "dng:interpolation-quality": "2" });
  }

  return async function decodeImage(file: File, progress: Progress = () => {}): Promise<DecodedImage> {
    const name = file.name || "This file";
    if (!file.size) throw new Error(fail.empty(name));
    const head = await readHead(file);
    const format = sniffFormat(head, file.name, file.type);
    if (!format) {
      const kind = kindOf(head, file.name, file.type);
      throw new Error(kind === "image" ? fail.broken(name) : fail.notPicture(name, kind));
    }
    if (UNSUPPORTED.has(format))
      throw new Error(fail.unsupported(name, format));
    const done = (decoded: Decoded): DecodedImage => ({
      ...decoded,
      width: decoded.bitmap.width,
      height: decoded.bitmap.height,
      format,
    });
    progress(RAW.has(format) ? "Opening camera RAW…" : `Opening ${label(format)}…`);
    try {
      if (format === "svg" || format === "svgz") return done(await decodeSvg(file, format));
      if (format === "pdf" || format === "ai") return done(await decodePdf(file, name));
      if (NATIVE[format] && !(format === "jpeg" && (await cmyk(file, head)))) {
        const decoded = await native(file, format, head);
        if (decoded) return done(decoded);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (RAW.has(format)) return done(await decodeRaw(name, bytes, format, progress));
      await paint();
      return done(await decodeWithMagick(name, bytes, format));
    } catch (error) {
      if (error instanceof DecodeError) throw new Error(error.message);
      throw new Error(fail.broken(name));
    }
  };
}
