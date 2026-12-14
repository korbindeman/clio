// Uploads that keep any file as its original, end to end in real browsers:
// the decoder (admin/decodeImage.ts) opens the file, uploadImage draws the
// display sizes, uploadOriginal sends the file itself in parts, and the
// server half (receiveOriginal, readImageForm) checks what arrives, with an
// in-memory bucket. The page's requests are handed to the server half here.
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
import sharp from "sharp";
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from "playwright";
import { receiveOriginal, type OriginalsEnv } from "../../src/originals.ts";
import { readImageForm } from "../../src/upload.ts";
import { FakeBucket, fakeMediaDb } from "../fakeR2.ts";
import { makeDng } from "./dng.ts";

const ORIGIN = "http://clio.test";
const dir = mkdtempSync(join(tmpdir(), "clio-originals-"));
const resolve = (specifier: string) => fileURLToPath(import.meta.resolve(specifier));
const MAGICK_WASM = resolve("@imagemagick/magick-wasm/magick.wasm");
const PDF_WORKER = resolve("pdfjs-dist/build/pdf.worker.min.mjs");
let bundle = "";
const files: Record<string, Buffer> = {};

before(async () => {
  writeFileSync(
    join(dir, "entry.ts"),
    `import { createImageDecoder } from ${JSON.stringify(fileURLToPath(new URL("../../src/admin/decodeImage.ts", import.meta.url)))};
import { uploadImage } from ${JSON.stringify(fileURLToPath(new URL("../../src/admin/uploadImage.ts", import.meta.url)))};
const decode = createImageDecoder({ magickWasm: "/magick.wasm", pdfWorker: "/pdf.worker.mjs" });
(globalThis as any).upload = async () => {
  const file = (document.getElementById("f") as HTMLInputElement).files![0];
  const progress: string[] = [];
  try {
    const result = await uploadImage("/upload", file, 1, (text) => progress.push(text), { item: "a" }, { decode, originals: "/originals" });
    return { result, progress };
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
  // Camera RAW, developed in the browser by LibRaw.
  files["DSC_0001.dng"] = Buffer.from(
    makeDng({ width: 256, height: 192, pixel: (x, y) => (x < 128 === y < 96 ? [200, 60, 60] : [60, 60, 200]) }),
  );
  // An uncompressed 16-bit scan of ~30 MB: sent in four parts.
  files["scan.tif"] = await sharp({ create: { width: 2600, height: 1950, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 50 } } })
    .toColourspace("rgb16")
    .tiff({ compression: "none" })
    .toBuffer();
  files["notes.txt"] = Buffer.from("Not a picture at all.\n");
});

after(() => rmSync(dir, { recursive: true, force: true }));

const engines: Record<string, BrowserType> = { chromium, webkit, firefox };
const wanted = (process.env.BROWSERS ?? "chromium,webkit,firefox").split(",").map((s) => s.trim());

for (const name of wanted) {
  const engine = engines[name];
  if (!engine) throw new Error(`Unknown browser ${name}`);
  describe(name, () => {
    let browser: Browser | undefined;
    let page: Page | undefined;
    let bucket: FakeBucket;
    let used: Set<string>;
    let saved: Awaited<ReturnType<typeof readImageForm>> | undefined;
    let refuseSave = false;
    const requests: string[] = [];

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
        if (path === "/magick.wasm") return route.fulfill({ contentType: "application/wasm", body: readFileSync(MAGICK_WASM) });
        if (path === "/pdf.worker.mjs") return route.fulfill({ contentType: "text/javascript", body: readFileSync(PDF_WORKER) });
        return route.fulfill({ contentType: "text/html", body: "<!doctype html><input type=file id=f>" });
      });
      // The page's uploads go to the server half here. (Playwright leaves
      // large bodies out of intercepted requests, so the page hands them over.)
      await page.exposeFunction("serve", async (method: string, url: string, base64: string, type: string) => {
        const env = { CMS_ORIGINALS: bucket, CMS_DB: fakeMediaDb(used) } as unknown as OriginalsEnv;
        const request = new Request(new URL(url, ORIGIN), {
          method,
          headers: type ? { "Content-Type": type } : {},
          body: Buffer.from(base64, "base64"),
        });
        const path = new URL(request.url).pathname;
        requests.push(`${method} ${path}${path === "/originals" && method === "POST" ? ` ${JSON.parse(Buffer.from(base64, "base64").toString()).action}` : ""}`);
        if (path === "/originals") {
          const response = await receiveOriginal(request, { env });
          return { status: response.status, body: await response.text() };
        }
        if (refuseSave) return { status: 409, body: JSON.stringify({ error: "This page changed in another window." }) };
        try {
          const form = await request.formData();
          assert.equal(form.get("item"), "a");
          saved = await readImageForm(form, "media-1", env);
          return { status: 200, body: JSON.stringify({ ok: true }) };
        } catch (error) {
          return { status: 400, body: JSON.stringify({ error: (error as Error).message }) };
        }
      });
      await page.addInitScript(() => {
        class FakeRequest {
          status = 0;
          responseText = "";
          timeout = 0;
          upload: { onprogress?: (event: unknown) => void } = {};
          onload?: () => void;
          onerror?: () => void;
          method = "";
          url = "";
          open(method: string, url: string) {
            this.method = method;
            this.url = url;
          }
          async send(body: unknown) {
            const encoded = new Response(body as BodyInit);
            const bytes = new Uint8Array(await encoded.arrayBuffer());
            let binary = "";
            for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            const type = body instanceof FormData ? encoded.headers.get("Content-Type") : "";
            const response = await (globalThis as any).serve(this.method, this.url, btoa(binary), type);
            this.upload.onprogress?.({ lengthComputable: true, loaded: bytes.length, total: bytes.length });
            this.status = response.status;
            this.responseText = response.body;
            this.onload?.();
          }
        }
        (globalThis as any).XMLHttpRequest = FakeRequest;
      });
      await page.goto(`${ORIGIN}/`);
      await page.addScriptTag({ content: bundle, type: "module" });
      await page.waitForFunction(() => (globalThis as any).upload);
    });
    after(() => browser?.close());

    async function upload(file: string) {
      bucket = new FakeBucket();
      used = new Set();
      saved = undefined;
      requests.length = 0;
      await page!.setInputFiles("#f", { name: file, mimeType: "", buffer: files[file] });
      return page!.evaluate(() => (globalThis as any).upload());
    }

    test("a camera RAW file is kept as it is, beside its display sizes", async (t) => {
      if (!page) return t.skip(`${name} not installed`);
      const { result, error } = await upload("DSC_0001.dng");
      assert.equal(error, undefined);
      assert.deepEqual(result, { ok: true });
      assert.ok(saved);
      assert.match(saved.originalKey, /^originals\/[a-f0-9-]{36}\.dng$/);
      assert.deepEqual([saved.width, saved.height], [256, 192]);
      assert.deepEqual(bucket.objects.get(saved.originalKey)?.bytes, new Uint8Array(files["DSC_0001.dng"]));
      assert.deepEqual(requests, ["POST /originals start", "PUT /originals", "POST /originals complete", "POST /upload"]);
    });

    test("a large file goes up in parts, with one progress over everything", async (t) => {
      if (!page) return t.skip(`${name} not installed`);
      const { result, error, progress } = await upload("scan.tif");
      assert.equal(error, undefined);
      assert.deepEqual(result, { ok: true });
      assert.equal(requests.filter((r) => r === "PUT /originals").length, Math.ceil(files["scan.tif"].length / (8 * 1024 * 1024)));
      assert.deepEqual(bucket.objects.get(saved!.originalKey)?.bytes, new Uint8Array(files["scan.tif"]));
      const percents = progress.filter((p: string) => p.startsWith("Uploading")).map((p: string) => Number(p.match(/\d+/)![0]));
      assert.deepEqual(percents, [...percents].sort((a, b) => a - b), `progress went backwards: ${percents}`);
      assert.equal(percents.at(-1), 100);
    });

    test("a file that isn't a picture is refused before anything is sent", async (t) => {
      if (!page) return t.skip(`${name} not installed`);
      const { error } = await upload("notes.txt");
      assert.equal(error, "notes.txt isn't a picture.");
      assert.deepEqual(requests, []);
    });

    test("an original whose image could not be saved is removed again", async (t) => {
      if (!page) return t.skip(`${name} not installed`);
      refuseSave = true;
      try {
        const { error } = await upload("DSC_0001.dng");
        assert.equal(error, "This page changed in another window.");
        assert.deepEqual(requests.at(-1), "POST /originals discard");
        assert.equal(bucket.objects.size, 0);
      } finally {
        refuseSave = false;
      }
    });
  });
}
