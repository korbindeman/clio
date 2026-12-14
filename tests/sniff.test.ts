import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { kindOf, sniffFormat } from "../src/sniff.ts";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));
const box = (type: string, ...brands: string[]) => {
  const size = 16 + brands.length * 4;
  return bytes([0, 0, 0, size], "ftyp", type, [0, 0, 0, 0], ...brands);
};
// A classic little-endian TIFF with one IFD holding these SHORT tags.
const tiff = (tags: [number, number][]) => {
  const ifd: number[] = [tags.length, 0];
  for (const [tag, value] of tags) ifd.push(tag & 255, tag >> 8, 3, 0, 1, 0, 0, 0, value & 255, value >> 8, 0, 0);
  return bytes("II*\0", [8, 0, 0, 0], ifd, [0, 0, 0, 0]);
};

test("pictures are known by their bytes, whatever their name or type says", async () => {
  const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).jpeg().toBuffer();
  const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: "red" } }).png().toBuffer();
  assert.equal(sniffFormat(jpeg, "photo.png", "image/png"), "jpeg");
  assert.equal(sniffFormat(png, "IMG_0001", ""), "png");
  assert.equal(sniffFormat(box("heic", "mif1", "heic")), "heic");
  assert.equal(sniffFormat(box("mif1", "mif1", "heic")), "heic");
  assert.equal(sniffFormat(box("avif", "mif1", "avif")), "avif");
  assert.equal(sniffFormat(box("crx ", "crx ")), "cr3");
  assert.equal(sniffFormat(bytes("8BPS", [0, 1])), "psd");
  assert.equal(sniffFormat(bytes("8BPS", [0, 2])), "psb");
  assert.equal(sniffFormat(bytes("%PDF-1.7\n")), "pdf");
  assert.equal(sniffFormat(bytes("%PDF-1.5\n"), "Poster.ai"), "ai");
  assert.equal(sniffFormat(bytes("%!PS-Adobe-3.0 EPSF-3.0")), "eps");
  assert.equal(sniffFormat(bytes("FUJIFILMCCD-RAW 0201")), "raf");
  assert.equal(sniffFormat(bytes("IIRO", [8, 0, 0, 0])), "orf");
  assert.equal(sniffFormat(bytes([0xff, 0x0a, 0xfa])), "jxl");
});

test("SVG is known through declarations, comments and Illustrator's doctype", () => {
  assert.equal(sniffFormat(bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')), "svg");
  const illustrator =
    '<?xml version="1.0"?>\n<!-- Generator: Adobe Illustrator -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x" [\n<!ENTITY a "b">\n]>\n<svg version="1.1">';
  assert.equal(sniffFormat(bytes(illustrator)), "svg");
  assert.equal(sniffFormat(bytes("<html><body>")), null);
  assert.equal(sniffFormat(bytes([0x1f, 0x8b, 8, 0]), "logo.svgz"), "svgz");
  assert.equal(sniffFormat(bytes([0x1f, 0x8b, 8, 0]), "notes.gz"), null);
});

test("TIFF files are told from the camera RAW files built on TIFF", () => {
  assert.equal(sniffFormat(tiff([[256, 100], [257, 100]])), "tiff");
  assert.equal(sniffFormat(tiff([[50706, 1]])), "dng");
  assert.equal(sniffFormat(tiff([[256, 100]]), "DSC_0001.NEF"), "nef");
  assert.equal(sniffFormat(tiff([[256, 100]]), "file", "image/x-sony-arw"), "arw");
  assert.equal(sniffFormat(tiff([[262, 32803]])), "raw");
  assert.equal(sniffFormat(bytes("II*\0", [16, 0, 0, 0], "CR", [2, 0])), "cr2");
});

test("formats without a signature are known by name", () => {
  const tga = new Uint8Array(18);
  tga[2] = 2;
  assert.equal(sniffFormat(tga, "texture.tga"), "tga");
  assert.equal(sniffFormat(tga, "texture.bin"), null);
  assert.equal(sniffFormat(new Uint8Array(40), "old.pict"), "pict");
});

test("sound and video are told apart from pictures and from each other", () => {
  assert.equal(kindOf(box("isom", "isom", "avc1")), "video");
  assert.equal(kindOf(box("qt  ", "qt  ")), "video");
  assert.equal(kindOf(box("M4A ", "M4A ", "mp42")), "audio");
  assert.equal(kindOf(box("mp42", "mp42"), "voice memo.m4a"), "audio");
  assert.equal(kindOf(box("heic", "mif1", "heic"), "clip.mov"), "image");
  assert.equal(kindOf(bytes("RIFF", [0, 0, 0, 0], "WAVE")), "audio");
  assert.equal(kindOf(bytes("RIFF", [0, 0, 0, 0], "AVI ")), "video");
  assert.equal(kindOf(bytes("RIFF", [0, 0, 0, 0], "WEBP")), "image");
  assert.equal(kindOf(bytes("FORM", [0, 0, 0, 0], "AIFF")), "audio");
  assert.equal(kindOf(bytes("ID3", [4, 0])), "audio");
  assert.equal(kindOf(bytes([0xff, 0xfb, 0x90, 0x64])), "audio");
  assert.equal(kindOf(bytes("fLaC")), "audio");
  assert.equal(kindOf(bytes([0x1a, 0x45, 0xdf, 0xa3])), "video");
  assert.equal(kindOf(bytes([0x1a, 0x45, 0xdf, 0xa3]), "song.mka"), "audio");
  const ogg = (packet: string) => bytes("OggS", new Array(22).fill(0), [1], [packet.length], packet);
  assert.equal(kindOf(ogg("\x01vorbis")), "audio");
  assert.equal(kindOf(ogg("\x80theora")), "video");
  const ts = new Uint8Array(188 * 3 + 1);
  ts[0] = ts[188] = ts[376] = 0x47;
  assert.equal(kindOf(ts), "video");
});

test("files the bytes don't settle fall back on their name and type", () => {
  const nothing = bytes("hello there");
  assert.equal(kindOf(nothing, "notes.txt", "text/plain"), "unknown");
  assert.equal(kindOf(nothing, "take 3.braw"), "video");
  assert.equal(kindOf(nothing, "", "audio/x-something"), "audio");
  assert.equal(kindOf(nothing, "broken.jpg"), "image");
});
