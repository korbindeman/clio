// Opening pictures in any format in real browsers (admin/decodeImage.ts):
// phone photos, camera RAW, TIFF and Photoshop files, JPEG XL and 2000, SVG,
// PDF and Illustrator files, and the files that aren't pictures at all.
// Every picture is the same four coloured quadrants (red, blue / green,
// yellow), so a decode that is turned, flipped or has its channels swapped
// fails, and colour-managed files (CMYK, Display P3) must come out as the
// colours they describe.
//
//   bun run test:browser                      # every installed browser
//   BROWSERS=chromium bun run test:browser    # one
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from "playwright";
import { makeDng } from "./dng.ts";

const ORIGIN = "http://clio.test";
const dir = mkdtempSync(join(tmpdir(), "clio-decode-"));
const resolve = (specifier: string) => fileURLToPath(import.meta.resolve(specifier));
const MAGICK_WASM = resolve("@imagemagick/magick-wasm/magick.wasm");
const PDF_WORKER = resolve("pdfjs-dist/build/pdf.worker.min.mjs");
let bundle = "";

type Rgb = readonly [number, number, number];
const PALETTE: Record<string, Rgb> = {
  red: [220, 40, 40],
  blue: [40, 60, 200],
  green: [40, 170, 60],
  yellow: [230, 200, 50],
};
const UPRIGHT = ["red", "blue", "green", "yellow"] as const;

// The upright test picture: RGBA, optionally with a see-through bottom right.
function quadrants(width: number, height: number, { clear = false } = {}) {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const corner = (y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1);
      pixels.set([...PALETTE[UPRIGHT[corner]], clear && corner === 3 ? 0 : 255], (y * width + x) * 4);
    }
  return pixels;
}
const image = (width: number, height: number, options?: { clear?: boolean }) =>
  sharp(quadrants(width, height, options), { raw: { width, height, channels: 4 } });
// The same picture stored the way a camera stores a portrait photo:
// landscape, with EXIF orientation 6 (turn 90° clockwise to view).
function sideways(width: number, height: number) {
  const upright = quadrants(width, height);
  const pixels = Buffer.alloc(width * height * 4);
  // Stored (x, y) shows at upright (height_stored - 1 - y, x).
  for (let y = 0; y < width; y++)
    for (let x = 0; x < height; x++)
      upright.copy(pixels, (y * height + x) * 4, ((x * width) + (width - 1 - y)) * 4, ((x * width) + (width - 1 - y)) * 4 + 4);
  return sharp(pixels, { raw: { width: height, height: width, channels: 4 } });
}

// A one-page PDF with the four quadrants as filled rectangles.
function pdf() {
  const fill = (name: keyof typeof PALETTE, x: number, y: number) =>
    `${PALETTE[name].map((c) => (c / 255).toFixed(4)).join(" ")} rg ${x} ${y} 150 100 re f`;
  const content = [fill("red", 0, 100), fill("blue", 150, 100), fill("green", 0, 0), fill("yellow", 150, 0)].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = text.length;
    text += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) text += `${String(at).padStart(10, "0")} 00000 n \n`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, "latin1");
}

// A TGA stored bottom-up, as most TGA writers do.
function tga(width: number, height: number) {
  const pixels = quadrants(width, height);
  const file = Buffer.alloc(18 + width * height * 3);
  file[2] = 2; // uncompressed true colour
  file.writeUInt16LE(width, 12);
  file.writeUInt16LE(height, 14);
  file[16] = 24;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const from = ((height - 1 - y) * width + x) * 4;
      const to = 18 + (y * width + x) * 3;
      file[to] = pixels[from + 2];
      file[to + 1] = pixels[from + 1];
      file[to + 2] = pixels[from];
    }
  return file;
}

function wav() {
  const samples = Buffer.alloc(8000);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

interface Expected {
  width: number;
  height: number;
  format: string;
  alpha?: boolean;
  reduced?: boolean;
  // Colours at the centres of the four quadrants (null: see-through).
  colours?: (Rgb | null)[];
  tolerance?: number;
  // A progress message that must (or, with "!", must not) appear.
  progress?: string[];
}
interface Case {
  name: string;
  type?: string;
  // Contents, or a path for large files.
  file: Buffer | string;
  expect: Expected | { error: string };
}
const cases: Case[] = [];
const quad = (width: number, height: number, format: string, extra: Partial<Expected> = {}): Expected => ({
  width,
  height,
  format,
  alpha: false,
  reduced: false,
  colours: UPRIGHT.map((name) => PALETTE[name]),
  tolerance: 8,
  ...extra,
});
// Colours as an independent colour manager (libvips) converts them to sRGB.
async function referenceColours(file: Buffer, width: number, height: number) {
  const { data, info } = await sharp(file).toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  return [
    [width / 4, height / 4],
    [(3 * width) / 4, height / 4],
    [width / 4, (3 * height) / 4],
    [(3 * width) / 4, (3 * height) / 4],
  ].map(([x, y]) => {
    const at = (Math.floor(y) * info.width + Math.floor(x)) * info.channels;
    return [data[at], data[at + 1], data[at + 2]] as const;
  });
}

before(async () => {
  writeFileSync(
    join(dir, "entry.ts"),
    `import { createImageDecoder } from ${JSON.stringify(fileURLToPath(new URL("../../src/admin/decodeImage.ts", import.meta.url)))};
const decode = createImageDecoder({ magickWasm: "/magick.wasm", pdfWorker: "/pdf.worker.mjs" });
(globalThis as any).inspect = async () => {
  const file = (document.getElementById("f") as HTMLInputElement).files![0];
  const progress: string[] = [];
  const started = performance.now();
  try {
    const result = await decode(file, (text) => progress.push(text));
    const ms = Math.round(performance.now() - started);
    const { bitmap, width, height } = result;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const at = (x: number, y: number) => Array.from(context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data);
    const samples = [at(width / 4, height / 4), at((3 * width) / 4, height / 4), at(width / 4, (3 * height) / 4), at((3 * width) / 4, (3 * height) / 4)];
    const sameSize = bitmap.width === width && bitmap.height === height;
    bitmap.close();
    canvas.width = canvas.height = 0;
    return { width, height, sameSize, alpha: result.alpha, reduced: result.reduced, format: result.format, samples, progress, ms };
  } catch (error) {
    return { error: (error as Error).message, progress };
  }
};
`,
  );
  execFileSync("bun", ["build", join(dir, "entry.ts"), "--outfile", join(dir, "bundle.js"), "--target", "browser"], {
    stdio: "ignore",
  });
  bundle = readFileSync(join(dir, "bundle.js"), "utf8");

  // Formats sharp (libvips) writes.
  const W = 240;
  const H = 160;
  cases.push({
    name: "phone photo.jpg",
    file: await sideways(160, 240).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer(),
    expect: quad(160, 240, "jpeg"),
  });
  const cmykJpeg = await image(W, H).withIccProfile("cmyk").jpeg({ quality: 95 }).toBuffer();
  cases.push({
    name: "print.jpg",
    file: cmykJpeg,
    expect: quad(W, H, "jpeg", { colours: await referenceColours(cmykJpeg, W, H), tolerance: 20 }),
  });
  cases.push({ name: "deep.png", file: await image(W, H).toColourspace("rgb16").png().toBuffer(), expect: quad(W, H, "png") });
  cases.push({
    name: "cut-out.png",
    file: await image(W, H, { clear: true }).png().toBuffer(),
    expect: quad(W, H, "png", { alpha: true, colours: [PALETTE.red, PALETTE.blue, PALETTE.green, null] }),
  });
  cases.push({
    name: "animation.gif",
    // Two frames: the quadrants, then all magenta. The first one counts.
    file: await sharp(Buffer.concat([quadrants(W, H), Buffer.alloc(W * H * 4, Buffer.from([255, 0, 255, 255]))]), {
      raw: { width: W, height: H * 2, channels: 4, pageHeight: H },
    })
      .gif()
      .toBuffer(),
    expect: quad(W, H, "gif", { tolerance: 12 }),
  });
  cases.push({ name: "photo.avif", file: await image(W, H).avif({ quality: 90 }).toBuffer(), expect: quad(W, H, "avif", { tolerance: 20 }) });
  cases.push({ name: "scan.tif", file: await image(W, H).removeAlpha().tiff({ compression: "lzw" }).toBuffer(), expect: quad(W, H, "tiff") });
  cases.push({
    name: "deep.tif",
    file: await image(W, H).removeAlpha().toColourspace("rgb16").tiff({ compression: "lzw" }).toBuffer(),
    expect: quad(W, H, "tiff"),
  });
  const cmykTiff = await image(W, H).withIccProfile("cmyk").tiff({ compression: "lzw" }).toBuffer();
  cases.push({
    name: "print.tif",
    file: cmykTiff,
    expect: quad(W, H, "tiff", { colours: await referenceColours(cmykTiff, W, H), tolerance: 20 }),
  });
  cases.push({
    name: "cut-out.tif",
    file: await image(W, H, { clear: true }).tiff({ compression: "lzw" }).toBuffer(),
    expect: quad(W, H, "tiff", { alpha: true, colours: [PALETTE.red, PALETTE.blue, PALETTE.green, null] }),
  });
  // Display P3: the stored numbers differ from the colours by up to ~45.
  cases.push({
    name: "wide gamut.tif",
    file: await image(W, H).removeAlpha().withIccProfile("p3").tiff({ compression: "lzw" }).toBuffer(),
    expect: quad(W, H, "tiff", { tolerance: 12 }),
  });
  // 45 megapixels: shrunk inside ImageMagick to under 40.
  const huge = join(dir, "huge.tif");
  await image(9000, 5000).removeAlpha().tiff({ compression: "lzw" }).toFile(huge);
  cases.push({ name: "huge.tif", file: huge, expect: quad(8485, 4714, "tiff", { reduced: true }) });

  // Formats ImageMagick writes (in Node).
  const magick = await import("@imagemagick/magick-wasm");
  await magick.initializeImageMagick(readFileSync(MAGICK_WASM));
  const png = await image(W, H).removeAlpha().png().toBuffer();
  const write = (format: string, quality?: number) =>
    magick.ImageMagick.read(png, (picture) => {
      if (quality) picture.quality = quality;
      return picture.write(format as never, (data) => Buffer.from(data));
    });
  for (const [name, format, magickFormat, tolerance] of [
    ["picture.bmp", "bmp", "BMP3", 2],
    ["picture.jxl", "jxl", "JXL", 12],
    ["picture.jp2", "jp2", "JP2", 8],
    ["render.exr", "exr", "EXR", 4],
    ["render.hdr", "hdr", "HDR", 6],
    ["texture.dds", "dds", "DDS", 20],
    ["picture.qoi", "qoi", "QOI", 2],
    ["picture.pcx", "pcx", "PCX", 2],
  ] as const)
    cases.push({ name, file: write(magickFormat, format === "jxl" ? 95 : undefined), expect: quad(W, H, format, { tolerance }) });
  cases.push({ name: "bottom-up.tga", file: tga(W, H), expect: quad(W, H, "tga", { tolerance: 2 }) });
  // A Photoshop file with a layer: the flattened composite counts.
  const layered = magick.MagickImageCollection.create();
  layered.push(magick.MagickImage.create(png));
  layered.push(magick.MagickImage.create(new magick.MagickColor("#ff00ff"), W, H));
  const psd = layered.write(magick.MagickFormat.Psd, (data) => Buffer.from(data));
  layered.dispose();
  cases.push({ name: "layers.psd", file: psd, expect: quad(W, H, "psd", { tolerance: 2 }) });

  // HEIC from an iPhone-like file (tests/fixtures/heic.py): stored landscape,
  // with an irot transform and EXIF orientation 6. Named and typed as a JPEG,
  // as some exports do.
  const heic = readFileSync(fileURLToPath(new URL("../fixtures/portrait.heic", import.meta.url)));
  cases.push({ name: "IMG_0001.heic", file: heic, expect: quad(160, 240, "heic", { tolerance: 16, progress: ["Opening HEIC…"] }) });
  cases.push({ name: "IMG_0002.JPG", type: "image/jpeg", file: heic, expect: quad(160, 240, "heic", { tolerance: 16 }) });

  // Camera RAW (DNG), portrait (orientation 6): developed by LibRaw, which
  // brightens it, so the colours are only near the palette.
  const U = (x: number, y: number) => PALETTE[UPRIGHT[(y < 128 ? 0 : 2) + (x < 96 ? 0 : 1)]];
  cases.push({
    name: "camera.dng",
    file: Buffer.from(makeDng({ width: 256, height: 192, orientation: 6, pixel: (x, y) => U(191 - y, x) })),
    expect: quad(192, 256, "dng", { tolerance: 45, progress: ["Opening camera RAW (this can take a while)…"] }),
  });
  // A full-size preview, as most cameras embed: used instead of developing
  // the sensor data (plain grey here, so using it would fail).
  const preview = await sideways(192, 256).removeAlpha().jpeg({ quality: 95 }).toBuffer();
  cases.push({
    name: "preview.dng",
    file: Buffer.from(
      makeDng({
        width: 256,
        height: 192,
        orientation: 6,
        pixel: () => [128, 128, 128],
        preview: { jpeg: new Uint8Array(preview), width: 256, height: 192 },
      }),
    ),
    expect: quad(192, 256, "dng", { tolerance: 12, progress: ["Opening camera RAW…", "!Opening camera RAW (this can take a while)…"] }),
  });

  // Drawings: an SVG with only a viewBox (bottom right left see-through),
  // compressed SVG, a PDF and an Illustrator file (a PDF inside).
  const svg = `<?xml version="1.0"?>
<!-- Drawn without width or height -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200">
  <rect width="150" height="100" fill="rgb(220,40,40)"/>
  <rect x="150" width="150" height="100" fill="rgb(40,60,200)"/>
  <rect y="100" width="150" height="100" fill="rgb(40,170,60)"/>
</svg>`;
  const drawing = quad(4000, 2667, "svg", { alpha: true, colours: [PALETTE.red, PALETTE.blue, PALETTE.green, null], tolerance: 2 });
  cases.push({ name: "logo.svg", file: Buffer.from(svg), expect: drawing });
  cases.push({ name: "logo.svgz", file: gzipSync(svg), expect: { ...drawing, format: "svgz" } });
  cases.push({ name: "poster.pdf", file: pdf(), expect: quad(4000, 2667, "pdf", { tolerance: 2, progress: ["Opening PDF…"] }) });
  cases.push({ name: "artwork.ai", type: "application/postscript", file: pdf(), expect: quad(4000, 2667, "ai", { tolerance: 2 }) });

  // Not pictures, or pictures the browser can't open.
  cases.push({ name: "interview.wav", file: wav(), expect: { error: "interview.wav is a sound file, not a picture." } });
  cases.push({
    name: "cover.jpg",
    type: "image/jpeg",
    file: Buffer.concat([Buffer.from("ID3\x04\0\0\0\0\0\0", "latin1"), Buffer.alloc(100)]),
    expect: { error: "cover.jpg is a sound file, not a picture." },
  });
  cases.push({
    name: "clip.mov",
    file: Buffer.from("\0\0\0\x14ftypqt  \0\0\x02\0qt  \0\0\0\x08mdat", "latin1"),
    expect: { error: "clip.mov is a video, not a picture." },
  });
  cases.push({ name: "notes.txt", file: Buffer.from("Shopping list\n- film\n- batteries\n"), expect: { error: "notes.txt isn't a picture." } });
  cases.push({
    name: "poster.eps",
    file: Buffer.from("%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 100 100\nnewpath 0 0 moveto 100 100 lineto stroke\nshowpage\n"),
    expect: { error: "poster.eps: this kind of file can't be opened in the browser. Export it as PDF, TIFF or JPEG and try again." },
  });
  cases.push({
    name: "broken.heic",
    file: heic.subarray(0, 700),
    expect: { error: "broken.heic couldn't be opened; it may be damaged or incomplete. Export it again and try again." },
  });
});

after(() => rmSync(dir, { recursive: true, force: true }));

const distance = (a: readonly number[], b: readonly number[]) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const engines: Record<string, BrowserType> = { chromium, webkit, firefox };
const wanted = (process.env.BROWSERS ?? "chromium,webkit,firefox").split(",").map((s) => s.trim());

for (const name of wanted) {
  const engine = engines[name];
  if (!engine) throw new Error(`Unknown browser ${name}`);
  describe(`decode in ${name}`, () => {
    let browser: Browser | undefined;
    let page: Page | undefined;
    before(async () => {
      try {
        browser = await engine.launch();
      } catch (error) {
        if (process.env.CI) throw error;
        console.warn(`${name} is not installed here; skipped.`);
        return;
      }
      page = await browser.newPage();
      await page.route(`${ORIGIN}/**`, (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/magick.wasm")
          return route.fulfill({ contentType: "application/wasm", body: readFileSync(MAGICK_WASM) });
        if (path === "/pdf.worker.mjs")
          return route.fulfill({ contentType: "text/javascript", body: readFileSync(PDF_WORKER) });
        return route.fulfill({ contentType: "text/html", body: "<!doctype html><input type=file id=f>" });
      });
      await page.goto(`${ORIGIN}/`);
      // The bundle is a module: PDF.js and ImageMagick use import.meta.
      await page.addScriptTag({ content: bundle, type: "module" });
      await page.waitForFunction(() => (globalThis as any).inspect);
    });
    after(() => browser?.close());

    test("every case", async (t) => {
      if (!page) return t.skip(`${name} not installed`);
      for (const c of cases)
        await t.test(c.name, async () => {
          await page!.setInputFiles(
            "#f",
            typeof c.file === "string" ? c.file : { name: c.name, mimeType: c.type ?? "", buffer: c.file },
          );
          const result = await page!.evaluate(() => (globalThis as any).inspect());
          if ("error" in c.expect) {
            assert.equal(result.error, c.expect.error);
            return;
          }
          assert.equal(result.error, undefined, `${c.name}: ${result.error}`);
          const e = c.expect;
          assert.deepEqual(
            { width: result.width, height: result.height, format: result.format, alpha: result.alpha, reduced: result.reduced, sameSize: result.sameSize },
            { width: e.width, height: e.height, format: e.format, alpha: e.alpha, reduced: e.reduced, sameSize: true },
          );
          e.colours?.forEach((expected, i) => {
            const [r, g, b, a] = result.samples[i];
            if (expected === null) return assert.equal(a, 0, `${c.name}: quadrant ${i + 1} should be see-through`);
            assert.equal(a, 255, `${c.name}: quadrant ${i + 1} should be opaque`);
            const nearest = Object.entries(PALETTE).sort((x, y) => distance(x[1], [r, g, b]) - distance(y[1], [r, g, b]))[0][0];
            assert.equal(nearest, UPRIGHT[i], `${c.name}: quadrant ${i + 1} is ${[r, g, b]}, nearest ${nearest}`);
            assert.ok(
              distance(expected, [r, g, b]) <= (e.tolerance ?? 8),
              `${c.name}: quadrant ${i + 1} is ${[r, g, b]}, expected ${expected}`,
            );
          });
          for (const message of e.progress ?? [])
            if (message.startsWith("!")) assert.ok(!result.progress.includes(message.slice(1)), `${c.name}: said ${message.slice(1)}`);
            else assert.ok(result.progress.includes(message), `${c.name}: progress was ${result.progress.join(" / ")}`);
          console.log(`${name} ${c.name}: ${result.ms} ms`);
        });
    });
  });
}
