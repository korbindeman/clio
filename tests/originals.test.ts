import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { MAX_ORIGINAL, PART_SIZE, partSizeFor, receiveOriginal, type OriginalsEnv } from "../src/originals.ts";
import { shareImage } from "../src/share.ts";
import { readImageForm } from "../src/upload.ts";
import { FakeBucket, fakeMediaDb } from "./fakeR2.ts";

function setup(used = new Set<string>()) {
  const bucket = new FakeBucket();
  const env = { CMS_ORIGINALS: bucket, CMS_DB: fakeMediaDb(used) } as unknown as OriginalsEnv;
  const call = async (method: string, body: BodyInit | object, query = "") => {
    const response = await receiveOriginal(
      new Request(`https://cms.test/api/admin/originals${query}`, {
        method,
        body: body instanceof Uint8Array || typeof body === "string" ? body : JSON.stringify(body),
      }),
      { env },
    );
    return { status: response.status, data: (await response.json()) as any };
  };
  return { bucket, env, used, call };
}

async function upload(call: ReturnType<typeof setup>["call"], bytes: Uint8Array, name: string, type = "") {
  const start = await call("POST", { action: "start", name, size: bytes.length, type });
  assert.equal(start.status, 200, start.data.error);
  const { key, uploadId, partSize } = start.data;
  const parts = [];
  for (let at = 0, part = 1; at < bytes.length; at += partSize, part++) {
    const sent = await call("PUT", bytes.slice(at, at + partSize), `?${new URLSearchParams({ key, uploadId, part: String(part) })}`);
    assert.equal(sent.status, 200, sent.data.error);
    parts.push({ partNumber: sent.data.part, etag: sent.data.etag });
  }
  return { key, uploadId, parts, complete: () => call("POST", { action: "complete", key, uploadId, parts }) };
}

test("an original of any type is stored as it is, in parts", async () => {
  const { bucket, call } = setup();
  const bytes = new Uint8Array(PART_SIZE * 2 + 12345).map((_, i) => (i * 31) % 251);
  const sent = await upload(call, bytes, "Scan 04 (final).TIFF", "image/tiff");
  assert.match(sent.key, /^originals\/[a-f0-9-]{36}\.tiff$/);
  assert.equal(sent.parts.length, 3);
  const done = await sent.complete();
  assert.deepEqual(done.data, { key: sent.key, size: bytes.length });
  const stored = bucket.objects.get(sent.key)!;
  assert.deepEqual(stored.bytes, bytes);
  assert.equal(stored.httpMetadata?.contentType, "image/tiff");
  // Downloads keep the file's name.
  assert.equal(stored.httpMetadata?.contentDisposition, "attachment; filename*=UTF-8''Scan%2004%20%28final%29.TIFF");
});

test("unknown types and names without an extension are still kept", async () => {
  const { bucket, call } = setup();
  const sent = await upload(call, new Uint8Array([1, 2, 3]), "IMG_0001", "not a type");
  assert.match(sent.key, /\.bin$/);
  assert.equal((await sent.complete()).status, 200);
  assert.equal(bucket.objects.get(sent.key)!.httpMetadata?.contentType, "application/octet-stream");
});

test("originals over the limit, empty files and bad steps are refused", async () => {
  const { call } = setup();
  const big = await call("POST", { action: "start", name: "huge.psb", size: MAX_ORIGINAL + 1 });
  assert.equal(big.status, 400);
  assert.match(big.data.error, /huge\.psb is larger than 2 GB/);
  assert.equal((await call("POST", { action: "start", name: "empty.cr3", size: 0 })).status, 400);
  assert.equal((await call("POST", { action: "rename" })).status, 400);
  assert.equal((await call("POST", "not json")).status, 400);
  const { key, uploadId } = (await call("POST", { action: "start", name: "a.heic", size: 3 })).data;
  const part = (query: Record<string, string>, body: BodyInit = new Uint8Array([1])) =>
    call("PUT", body as Uint8Array, `?${new URLSearchParams(query)}`);
  assert.equal((await part({ key: "originals/../secret.txt", uploadId, part: "1" })).status, 400);
  assert.equal((await part({ key: "abc/640.webp", uploadId, part: "1" })).status, 400);
  assert.equal((await part({ key, uploadId, part: "0" })).status, 400);
  assert.equal((await part({ key, uploadId, part: "10001" })).status, 400);
  assert.equal((await part({ key, uploadId, part: "1" }, new Uint8Array())).status, 400);
  // A part for an upload that doesn't exist fails without storing anything.
  assert.equal((await part({ key, uploadId: "nope", part: "1" })).status, 500);
  const completed = await call("POST", { action: "complete", key, uploadId, parts: [{ partNumber: "1", etag: 5 }] });
  assert.equal(completed.status, 400);
  const response = await receiveOriginal(new Request("https://cms.test/", { method: "DELETE" }), {
    env: setup().env,
  });
  assert.equal(response.status, 405);
});

test("parts of unequal size are refused when the upload completes", async () => {
  const { call } = setup();
  const { key, uploadId } = (await call("POST", { action: "start", name: "a.dng", size: 30 })).data;
  const parts = [];
  for (const [part, size] of [[1, 10], [2, 20]]) {
    const sent = await call("PUT", new Uint8Array(size), `?${new URLSearchParams({ key, uploadId, part: String(part) })}`);
    parts.push({ partNumber: sent.data.part, etag: sent.data.etag });
  }
  const done = await call("POST", { action: "complete", key, uploadId, parts });
  assert.equal(done.status, 500);
  assert.match(done.data.error, /could not be stored/);
});

test("an aborted upload leaves nothing, and aborting twice is fine", async () => {
  const { bucket, call } = setup();
  const sent = await upload(call, new Uint8Array(10), "a.nef");
  for (let i = 0; i < 2; i++)
    assert.equal((await call("POST", { action: "abort", key: sent.key, uploadId: sent.uploadId })).status, 200);
  assert.equal(bucket.uploads.size, 0);
  assert.equal((await sent.complete()).status, 500);
  assert.equal(bucket.objects.size, 0);
});

test("discard removes an original no image uses, and keeps one an image uses", async () => {
  const { bucket, used, call } = setup();
  const kept = await upload(call, new Uint8Array(10), "kept.heic");
  await kept.complete();
  const spare = await upload(call, new Uint8Array(10), "spare.heic");
  await spare.complete();
  used.add(kept.key);
  for (const key of [kept.key, spare.key]) assert.equal((await call("POST", { action: "discard", key })).status, 200);
  assert.ok(bucket.objects.has(kept.key));
  assert.ok(!bucket.objects.has(spare.key));
  assert.equal((await call("POST", { action: "discard", key: "abc/640.webp" })).status, 400);
});

test("huge originals use bigger parts, so they stay within 10,000", () => {
  assert.equal(partSizeFor(1), PART_SIZE);
  assert.equal(partSizeFor(MAX_ORIGINAL), PART_SIZE);
  const size = 200 * 1024 * 1024 * 1024;
  assert.ok(Math.ceil(size / partSizeFor(size)) <= 10_000);
  assert.equal(partSizeFor(size) % (1024 * 1024), 0);
});

// The image form uploadImage sends with an original already stored.
async function imageForm(width: number, height: number, fields: Record<string, string>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const sizes = [...new Set([320, 640, 960, 1440, 1920, 2560].map((n) => Math.min(n, width)))];
  for (const size of sizes) {
    const h = Math.max(1, Math.round((height * size) / width));
    const bytes = await sharp({ create: { width: size, height: h, channels: 3, background: "gray" } }).webp().toBuffer();
    form.append(String(size), new File([new Uint8Array(bytes)], `${size}.webp`));
  }
  const share = shareImage("", width, height);
  const preview = await sharp({ create: { width: share.width, height: share.height, channels: 3, background: "gray" } }).jpeg().toBuffer();
  form.append("share", new File([new Uint8Array(preview)], "share.jpg"));
  const tiny = await sharp({ create: { width: 24, height: 16, channels: 3, background: "gray" } }).webp().toBuffer();
  form.append("placeholder", `data:image/webp;base64,${tiny.toString("base64")}`);
  return form;
}

test("an image form may name a stored original instead of carrying it", async () => {
  const { bucket, used, env, call } = setup();
  const sent = await upload(call, new Uint8Array(100), "DSC_0042.NEF");
  await sent.complete();
  const form = await imageForm(6000, 4000, { originalKey: sent.key, width: "6000", height: "4000" });
  const read = await readImageForm(form, "media-1", env);
  assert.equal(read.originalKey, sent.key);
  assert.equal(read.width, 6000);
  assert.equal(read.height, 4000);
  assert.equal(read.variants.length, 6);
  // The stored original isn't sent again, and a failed save doesn't delete it.
  assert.ok(read.objects.every((o) => !o.key.startsWith("originals/")));
  // Without the bindings, a stored original can't be checked.
  await assert.rejects(readImageForm(form, "media-1"), /can't receive originals/);
  // Display sizes that don't match the size the browser gave are refused.
  const wrong = await imageForm(6000, 4000, { originalKey: sent.key, width: "6000", height: "3000" });
  await assert.rejects(readImageForm(wrong, "media-1", env), /invalid dimensions/);
  for (const [width, height] of [["", "4000"], ["0", "4000"], ["6000.5", "4000"]]) {
    const missing = await imageForm(6000, 4000, { originalKey: sent.key, width, height });
    await assert.rejects(readImageForm(missing, "media-1", env), /size is missing/);
  }
  const huge = await imageForm(20000, 10000, { originalKey: sent.key, width: "20000", height: "10000" });
  await assert.rejects(readImageForm(huge, "media-1", env), /100 megapixels/);
  // Keys that aren't stored originals, or that another image keeps, are refused.
  for (const key of ["originals/missing.nef", "abc/640.webp", "originals/x.NEF"]) {
    const other = await imageForm(6000, 4000, { originalKey: key, width: "6000", height: "4000" });
    await assert.rejects(readImageForm(other, "media-1", env), /upload was lost/);
  }
  used.add(sent.key);
  await assert.rejects(readImageForm(form, "media-2", env), /upload was lost/);
  assert.ok(bucket.objects.has(sent.key));
});
