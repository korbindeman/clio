// Writes small, real DNG files for the decoder tests: uncompressed 16-bit
// Bayer (RGGB) sensor data with the tags LibRaw needs, an orientation, and
// optionally an embedded JPEG preview the way cameras store one. The "camera"
// records linear sRGB, so known sRGB colours come back as those colours.

// TIFF field types: 1 BYTE, 2 ASCII, 3 SHORT, 4 LONG, 5 RATIONAL, 10 SRATIONAL.
type Field = { type: 1 | 2 | 3 | 4 | 5 | 10; values: number[] };
const BYTE = (...values: number[]): Field => ({ type: 1, values });
const ASCII = (text: string): Field => ({ type: 2, values: [...new TextEncoder().encode(text), 0] });
const SHORT = (...values: number[]): Field => ({ type: 3, values });
const LONG = (...values: number[]): Field => ({ type: 4, values });
// Rationals are given as numerator, denominator pairs.
const RATIONAL = (...values: number[]): Field => ({ type: 5, values });
const SRATIONAL = (...values: number[]): Field => ({ type: 10, values });
const UNIT = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 4, 10: 4 } as const;

// A little-endian TIFF built front to back: data first, then each IFD with
// its out-of-line values right after it.
class Tiff {
  private chunks: Uint8Array[] = [new Uint8Array([0x49, 0x49, 42, 0, 0, 0, 0, 0])];
  private size = 8;

  append(bytes: Uint8Array) {
    const at = this.size;
    this.chunks.push(bytes);
    this.size += bytes.length;
    if (this.size % 2) this.append(new Uint8Array(1));
    return at;
  }

  ifd(entries: [tag: number, field: Field][]) {
    const sorted = [...entries].sort((a, b) => a[0] - b[0]);
    const head = 2 + sorted.length * 12 + 4;
    const bytesOf = (f: Field) => f.values.length * UNIT[f.type];
    const extra = sorted.reduce((sum, [, f]) => {
      const n = bytesOf(f);
      return n > 4 ? sum + n + (n % 2) : sum;
    }, 0);
    const at = this.size;
    const out = new DataView(new ArrayBuffer(head + extra));
    out.setUint16(0, sorted.length, true);
    let spill = head;
    sorted.forEach(([tag, field], i) => {
      const entry = 2 + i * 12;
      const rational = field.type === 5 || field.type === 10;
      out.setUint16(entry, tag, true);
      out.setUint16(entry + 2, field.type, true);
      out.setUint32(entry + 4, rational ? field.values.length / 2 : field.values.length, true);
      let target = entry + 8;
      const n = bytesOf(field);
      if (n > 4) {
        out.setUint32(entry + 8, at + spill, true);
        target = spill;
        spill += n + (n % 2);
      }
      field.values.forEach((v, j) => {
        if (field.type <= 2) out.setUint8(target + j, v);
        else if (field.type === 3) out.setUint16(target + j * 2, v, true);
        else if (field.type === 10) out.setInt32(target + j * 4, v, true);
        else out.setUint32(target + j * 4, v, true);
      });
    });
    return this.append(new Uint8Array(out.buffer));
  }

  finish(firstIfd: number) {
    const file = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      file.set(chunk, offset);
      offset += chunk.length;
    }
    new DataView(file.buffer).setUint32(4, firstIfd, true);
    return file;
  }
}

const toLinear = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
// XYZ (D65) to linear sRGB, as ColorMatrix1: the camera records linear sRGB.
const XYZ_TO_SRGB = [
  3.2404542, -1.5371385, -0.4985314, -0.969266, 1.8760108, 0.041556, 0.0556434, -0.2040259,
  1.0572252,
];

export interface DngOptions {
  width: number;
  height: number;
  // The 8-bit sRGB colour at each sensor pixel, as the sensor reads out
  // (before orientation).
  pixel: (x: number, y: number) => readonly [number, number, number];
  // EXIF-style orientation (1-8).
  orientation?: number;
  // An embedded JPEG preview, stored like the sensor data (not rotated).
  preview?: { jpeg: Uint8Array; width: number; height: number };
}

export function makeDng({ width, height, pixel, orientation = 1, preview }: DngOptions) {
  const tiff = new Tiff();
  const sensor = new Uint8Array(width * height * 2);
  const view = new DataView(sensor.buffer);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const channel = (y % 2) + (x % 2); // RGGB: 0 red, 1 green, 2 blue
      view.setUint16((y * width + x) * 2, Math.round(toLinear(pixel(x, y)[channel]) * 65535), true);
    }
  const sensorAt = tiff.append(sensor);
  const previewAt = preview ? tiff.append(preview.jpeg) : 0;
  const raw: [number, Field][] = [
    [254, LONG(0)],
    [256, LONG(width)],
    [257, LONG(height)],
    [258, SHORT(16)],
    [259, SHORT(1)],
    [262, SHORT(32803)], // CFA
    [273, LONG(sensorAt)],
    [277, SHORT(1)],
    [278, LONG(height)],
    [279, LONG(sensor.length)],
    [284, SHORT(1)],
    [33421, SHORT(2, 2)], // CFARepeatPatternDim
    [33422, BYTE(0, 1, 1, 2)], // CFAPattern: RGGB
    [50710, BYTE(0, 1, 2)], // CFAPlaneColor
    [50711, SHORT(1)], // CFALayout
    [50714, LONG(0)], // BlackLevel
    [50717, LONG(65535)], // WhiteLevel
  ];
  const camera: [number, Field][] = [
    [271, ASCII("Clio")],
    [272, ASCII("Test Camera")],
    [274, SHORT(orientation)],
    [50706, BYTE(1, 4, 0, 0)], // DNGVersion
    [50707, BYTE(1, 1, 0, 0)], // DNGBackwardVersion
    [50708, ASCII("Clio Test Camera")],
    [50721, SRATIONAL(...XYZ_TO_SRGB.flatMap((v) => [Math.round(v * 10000), 10000]))],
    [50728, RATIONAL(1, 1, 1, 1, 1, 1)], // AsShotNeutral
    [50778, SHORT(21)], // CalibrationIlluminant1: D65
  ];
  if (!preview) return tiff.finish(tiff.ifd([...raw, ...camera]));
  // As cameras do: IFD 0 is the preview, the sensor data is a sub-IFD.
  const rawIfd = tiff.ifd(raw);
  return tiff.finish(
    tiff.ifd([
      [254, LONG(1)],
      [256, LONG(preview.width)],
      [257, LONG(preview.height)],
      [258, SHORT(8, 8, 8)],
      [259, SHORT(7)], // JPEG
      [262, SHORT(6)], // YCbCr
      [273, LONG(previewAt)],
      [277, SHORT(3)],
      [278, LONG(preview.height)],
      [279, LONG(preview.jpeg.length)],
      [284, SHORT(1)],
      [330, LONG(rawIfd)], // SubIFDs
      ...camera,
    ]),
  );
}
