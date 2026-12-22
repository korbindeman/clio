// What a file is, from its first bytes. Files from Windows, cameras and phones
// often carry a wrong or empty type and extension, so the bytes decide; the
// name and type only break ties (a TIFF that is a camera RAW, an MP4 that is
// only sound, a PDF that is an Illustrator file) and name formats that have
// no signature at all (TGA, PICT).
// How much of a file `sniffFormat` and `kindOf` look at.
export const HEAD_BYTES = 64 * 1024;
const ascii = (bytes, at, length) => {
    let text = "";
    for (let i = at; i < at + length && i < bytes.length; i++)
        text += String.fromCharCode(bytes[i]);
    return text;
};
const starts = (bytes, signature, at = 0) => bytes.length >= at + signature.length &&
    signature.every((b, i) => b === null || bytes[at + i] === b);
const u16 = (bytes, at, little) => little ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];
const u32 = (bytes, at, little) => little
    ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
    : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
const extension = (name = "") => /\.([^./\\]+)$/.exec(name.toLowerCase())?.[1] ?? "";
// Camera RAW formats that are TIFF files inside: only the extension (or
// type) tells them from a TIFF when the bytes don't.
const TIFF_RAW = new Set([
    "nef", "nrw", "arw", "srf", "sr2", "pef", "srw", "3fr", "fff", "erf", "kdc", "dcr", "dcs",
    "k25", "mos", "mef", "iiq", "rwl", "raw", "cap", "eip", "gpr",
]);
// Types some systems give camera RAW files, by format.
const RAW_TYPES = {
    "image/x-nikon-nef": "nef",
    "image/x-nikon-nrw": "nrw",
    "image/x-sony-arw": "arw",
    "image/x-sony-sr2": "sr2",
    "image/x-sony-srf": "srf",
    "image/x-pentax-pef": "pef",
    "image/x-samsung-srw": "srw",
    "image/x-hasselblad-3fr": "3fr",
    "image/x-hasselblad-fff": "fff",
    "image/x-epson-erf": "erf",
    "image/x-kodak-kdc": "kdc",
    "image/x-kodak-dcr": "dcr",
    "image/x-kodak-k25": "k25",
    "image/x-leaf-mos": "mos",
    "image/x-mamiya-mef": "mef",
    "image/x-phaseone-iiq": "iiq",
};
// Formats without a signature, known by extension or type.
const BY_NAME = {
    tga: "tga", icb: "tga", vda: "tga", vst: "tga",
    pct: "pict", pict: "pict",
    wbmp: "wbmp",
    iiq: "iiq",
};
const BY_TYPE = {
    "image/x-tga": "tga",
    "image/x-targa": "tga",
    "image/tga": "tga",
    "image/x-pict": "pict",
    "image/pict": "pict",
    "image/vnd.wap.wbmp": "wbmp",
};
// The TIFF tags of the first IFD (classic TIFF) with their first value
// (SHORT or LONG), or null when the IFD lies beyond the bytes we have.
export function tiffTags(head) {
    const little = head[0] === 0x49;
    const ifd = u32(head, 4, little);
    if (ifd < 8 || ifd + 2 > head.length)
        return null;
    const count = u16(head, ifd, little);
    const tags = new Map();
    for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > head.length)
            return tags;
        const type = u16(head, entry + 2, little);
        // The first value, when it fits in the entry (SHORT or LONG).
        const value = type === 3 ? u16(head, entry + 8, little) : u32(head, entry + 8, little);
        tags.set(u16(head, entry, little), value);
    }
    return tags;
}
function tiffFormat(head, ext, type) {
    // Canon CR2: "CR" and major version 2 after the header.
    if (ascii(head, 8, 2) === "CR" && head[10] === 2)
        return "cr2";
    const raw = TIFF_RAW.has(ext) ? ext : RAW_TYPES[type];
    const big = head[2] === 0x2b || head[3] === 0x2b;
    const tags = big ? null : tiffTags(head);
    if (tags?.has(50706))
        return "dng"; // DNGVersion
    if (ext === "dng" || type === "image/x-adobe-dng")
        return "dng";
    if (raw)
        return raw;
    if (tags) {
        // Sensor data (CFA or linear raw) in the first IFD, or a reduced-size
        // preview first with the full picture in sub-IFDs: a camera RAW.
        const photometric = tags.get(262);
        if (photometric === 32803 || photometric === 34892)
            return "raw";
        if (tags.get(254) === 1 && tags.has(330) && tags.has(271))
            return "raw";
    }
    return "tiff";
}
// ISO base media files (HEIF, AVIF, CR3, MP4, MOV, M4A, 3GP…): the brands
// in the "ftyp" box.
function brands(head) {
    const size = u32(head, 0, false);
    const list = [ascii(head, 8, 4)];
    for (let at = 16; at + 4 <= Math.min(size, head.length, 256); at += 4)
        list.push(ascii(head, at, 4));
    return list;
}
function bmffImage(list) {
    const has = (...names) => names.some((n) => list.includes(n));
    if (list[0] === "crx ")
        return "cr3";
    if (has("avif", "avis"))
        return "avif";
    if (has("heic", "heix", "heim", "heis", "hevc", "hevx"))
        return "heic";
    if (has("mif1", "msf1", "mif2", "miaf"))
        return "heif";
    if (has("jxl "))
        return "jxl";
    return null;
}
// An SVG: XML whose first element is <svg>, after an optional byte order
// mark, XML declaration, comments and doctype (Illustrator's has entities).
function isSvg(head) {
    const encoding = starts(head, [0xff, 0xfe]) ? "utf-16le" : starts(head, [0xfe, 0xff]) ? "utf-16be" : "utf-8";
    let text = new TextDecoder(encoding).decode(head.subarray(0, 16384)).replace(/^\uFEFF/, "");
    for (;;) {
        text = text.trimStart();
        let end = -1;
        if (text.startsWith("<?"))
            end = text.indexOf("?>") + 2;
        else if (text.startsWith("<!--"))
            end = text.indexOf("-->") + 3;
        else if (text.startsWith("<!")) {
            const subset = text.indexOf("[");
            const close = text.indexOf(">");
            end = subset >= 0 && subset < close ? text.indexOf(">", text.indexOf("]", subset)) + 1 : close + 1;
        }
        else
            break;
        if (end <= 0)
            return false;
        text = text.slice(end);
    }
    return /^<(\w+:)?svg[\s>/]/.test(text);
}
// The picture format of a file, from its first bytes (`HEAD_BYTES` are
// plenty), or null when it isn't a picture. Formats this package can't
// decode still have a name (for example "eps"), so the error can say so.
export function sniffFormat(head, name = "", type = "") {
    const ext = extension(name);
    type = type.toLowerCase();
    const b = head;
    if (starts(b, [0xff, 0xd8, 0xff]))
        return "jpeg";
    if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        return "png";
    if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")
        return "gif";
    if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP")
        return "webp";
    if (ascii(b, 0, 4) === "II*\0" || ascii(b, 0, 4) === "MM\0*")
        return tiffFormat(b, ext, type);
    if (ascii(b, 0, 4) === "II+\0" || ascii(b, 0, 4) === "MM\0+")
        return tiffFormat(b, ext, type);
    if (ascii(b, 4, 4) === "ftyp")
        return bmffImage(brands(b));
    if (ascii(b, 0, 4) === "8BPS")
        return u16(b, 4, false) === 2 ? "psb" : "psd";
    if (starts(b, [0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))
        return "jp2";
    if (starts(b, [0xff, 0x4f, 0xff, 0x51]))
        return "j2k";
    if (starts(b, [0xff, 0x0a]))
        return "jxl";
    if (starts(b, [0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))
        return "jxl";
    if (ascii(b, 0, 4) === "IIRO" || ascii(b, 0, 4) === "IIRS" || ascii(b, 0, 4) === "MMOR")
        return "orf";
    if (ascii(b, 0, 4) === "IIU\0")
        return ext === "rwl" ? "rwl" : "rw2";
    if (ascii(b, 0, 2) === "II" && u32(b, 2, true) === 0x1a && ascii(b, 6, 8) === "HEAPCCDR")
        return "crw";
    if (ascii(b, 0, 15) === "FUJIFILMCCD-RAW")
        return "raf";
    if (ascii(b, 0, 4) === "FOVb")
        return "x3f";
    if (starts(b, [0, 0x4d, 0x52, 0x4d]))
        return "mrw";
    if (starts(b, [0x49, 0x49, 0xbc, 0x01]))
        return "jxr";
    // BMP: "BM" and a known header size.
    if (ascii(b, 0, 2) === "BM" && [12, 16, 40, 52, 56, 64, 108, 124].includes(u32(b, 14, true)))
        return "bmp";
    // ICO and CUR: a plausible directory.
    if (starts(b, [0, 0, null, 0]) &&
        (b[2] === 1 || b[2] === 2) &&
        u16(b, 4, true) >= 1 &&
        u16(b, 4, true) <= 256 &&
        b.length >= 22 &&
        b[9] === 0 &&
        u32(b, 14, true) > 0 &&
        u32(b, 18, true) >= 6 + 16 * u16(b, 4, true))
        return b[2] === 1 ? "ico" : "cur";
    if (starts(b, [0x76, 0x2f, 0x31, 0x01]))
        return "exr";
    if (ascii(b, 0, 10) === "#?RADIANCE" || ascii(b, 0, 6) === "#?RGBE")
        return "hdr";
    if (ascii(b, 0, 4) === "DDS ")
        return "dds";
    if (ascii(b, 0, 4) === "qoif")
        return "qoi";
    if (ascii(b, 0, 9) === "gimp xcf ")
        return "xcf";
    if (starts(b, [0x8a, 0x4d, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        return "mng";
    if (starts(b, [0x8b, 0x4a, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        return "jng";
    if (starts(b, [0x59, 0xa6, 0x6a, 0x95]))
        return "sun";
    if (ascii(b, 0, 9) === "SIMPLE  =")
        return "fits";
    if (ascii(b, 0, 4) === "SDPX" || ascii(b, 0, 4) === "XPDS")
        return "dpx";
    if (starts(b, [0x80, 0x2a, 0x5f, 0xd7]))
        return "cin";
    if (ascii(b, 0, 4) === "icns")
        return "icns";
    if (starts(b, [0x0a, null, 0x01]) && [0, 2, 3, 4, 5].includes(b[1]) && [1, 2, 4, 8].includes(b[3]))
        return "pcx";
    if (starts(b, [0x01, 0xda]) && b[2] <= 1 && (b[3] === 1 || b[3] === 2))
        return "sgi";
    if (/^P[1-7]\s/.test(ascii(b, 0, 3)))
        return "pnm";
    if (/^P[Ff]\s/.test(ascii(b, 0, 3)))
        return "pfm";
    // Windows metafiles: drawings this package can't open.
    if (starts(b, [0xd7, 0xcd, 0xc6, 0x9a]) || (starts(b, [1, 0, 0, 0]) && ascii(b, 40, 4) === " EMF"))
        return ext === "emf" ? "emf" : "wmf";
    // PDF may have a few bytes before its header; Illustrator files are PDF.
    const start = ascii(b, 0, 1024).indexOf("%PDF-");
    if (start >= 0)
        return ext === "ai" || type === "application/illustrator" ? "ai" : "pdf";
    if (ascii(b, 0, 4) === "%!PS" || starts(b, [0xc5, 0xd0, 0xd3, 0xc6]))
        return ext === "ps" ? "ps" : "eps";
    // Compressed SVG: gzip with a name or type that says so.
    if (starts(b, [0x1f, 0x8b]) && (ext === "svgz" || type === "image/svg+xml"))
        return "svgz";
    if (isSvg(b))
        return "svg";
    // An SVG with more preamble than we read: XML named .svg.
    if ((ext === "svg" || type === "image/svg+xml") && /^(\uFEFF|\xEF\xBB\xBF)?\s*</.test(ascii(b, 0, 64)))
        return "svg";
    // TGA has no signature: trust the name, if the header is plausible.
    const named = BY_NAME[ext] ?? BY_TYPE[type];
    if (named === "tga")
        return b.length >= 18 && b[1] <= 1 && [1, 2, 3, 9, 10, 11].includes(b[2]) ? "tga" : null;
    if (named)
        return named;
    return null;
}
const AUDIO_EXT = new Set([
    "mp3", "mp2", "wav", "wave", "aif", "aiff", "aifc", "flac", "ogg", "oga", "opus", "spx", "m4a",
    "m4b", "m4p", "m4r", "aac", "adts", "wma", "amr", "awb", "caf", "ac3", "eac3", "ec3", "ape",
    "mpc", "mid", "midi", "wv", "dsf", "dff", "au", "snd", "ra", "mka", "weba", "3ga",
]);
const VIDEO_EXT = new Set([
    "mp4", "m4v", "mov", "qt", "avi", "mkv", "webm", "wmv", "asf", "flv", "f4v", "mpg", "mpeg",
    "mpe", "m1v", "m2v", "vob", "ts", "mts", "m2ts", "m2t", "3gp", "3g2", "mxf", "ogv", "ogm", "rm",
    "rmvb", "dv", "divx", "hevc", "h264", "h265", "braw", "r3d", "crm", "insv", "lrv", "mod", "tod",
]);
const IMAGE_EXT = new Set([
    "jpg", "jpeg", "jpe", "jfif", "png", "gif", "webp", "bmp", "dib", "ico", "cur", "tif", "tiff",
    "heic", "heif", "hif", "avif", "jxl", "jp2", "j2k", "jpf", "jpx", "psd", "psb", "svg", "svgz",
    "pdf", "ai", "eps", "ps", "dng", "cr2", "cr3", "crw", "orf", "rw2", "raf", "x3f", "mrw", "exr",
    "hdr", "dds", "qoi", "xcf", "pcx", "tga", "jxr", "wdp", "hdp", "emf", "wmf", "icns",
    ...TIFF_RAW,
]);
// Sound or video from the bytes; null when the bytes don't say.
function media(b, ext, type) {
    const audioNamed = AUDIO_EXT.has(ext) || type.startsWith("audio/");
    const box = ascii(b, 4, 4);
    if (box === "ftyp") {
        const major = ascii(b, 8, 4);
        if (["M4A ", "M4B ", "M4P ", "F4A ", "F4B "].includes(major))
            return "audio";
        return audioNamed ? "audio" : "video";
    }
    // Old QuickTime files start with other atoms.
    if (["moov", "mdat", "wide", "free", "skip", "pnot"].includes(box) && u32(b, 0, false) >= 8)
        return audioNamed ? "audio" : "video";
    // Matroska and WebM (EBML): sound only when named so.
    if (starts(b, [0x1a, 0x45, 0xdf, 0xa3]))
        return audioNamed ? "audio" : "video";
    if (ascii(b, 0, 4) === "RIFF") {
        const form = ascii(b, 8, 4);
        if (form === "WAVE" || form === "RMID")
            return "audio";
        if (form === "AVI " || form === "CDXA")
            return "video";
    }
    if (ascii(b, 0, 4) === "FORM" && ["AIFF", "AIFC", "8SVX"].includes(ascii(b, 8, 4)))
        return "audio";
    if (ascii(b, 0, 4) === "OggS") {
        // The first packet names the codec.
        const packet = ascii(b, 27 + b[26], 8);
        if (/^(\x01vorbis|OpusHead|\x7fFLAC|Speex)/.test(packet))
            return "audio";
        if (/^(\x80theora|\x01video|fishead|\x80kate)/.test(packet))
            return "video";
        return ext === "ogv" || type.startsWith("video/") ? "video" : "audio";
    }
    if (["fLaC", "caff", "MAC ", "MThd", "wvpk", "DSD ", "FRM8", ".snd"].includes(ascii(b, 0, 4)) ||
        ascii(b, 0, 3) === "ID3" ||
        ascii(b, 0, 5) === "#!AMR")
        return "audio";
    if (ascii(b, 0, 4) === ".RMF" || ascii(b, 0, 4) === "FLV\x01")
        return "video";
    // ASF: Windows Media audio or video, by name.
    if (starts(b, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62]))
        return audioNamed ? "audio" : "video";
    // MPEG program stream, video elementary stream, MXF.
    if (starts(b, [0, 0, 1, 0xba]) || starts(b, [0, 0, 1, 0xb3]))
        return "video";
    if (starts(b, [0x06, 0x0e, 0x2b, 0x34, 0x02, 0x05, 0x01, 0x01]))
        return "video";
    // MPEG transport stream: a sync byte every 188 bytes (192 for M2TS).
    const sync = (at, step) => b.length > at + step * 2 && b[at] === 0x47 && b[at + step] === 0x47 && b[at + step * 2] === 0x47;
    if (sync(0, 188) || sync(4, 192))
        return "video";
    // ADTS AAC, then MPEG audio (MP3) frames, then AC-3.
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0)
        return "audio";
    if (b[0] === 0xff &&
        (b[1] & 0xe0) === 0xe0 &&
        (b[1] & 0x06) !== 0 &&
        (b[2] & 0xf0) !== 0xf0 &&
        (b[2] & 0x0c) !== 0x0c)
        return "audio";
    if (starts(b, [0x0b, 0x77]))
        return "audio";
    return null;
}
// Whether a file is a picture, a video or sound, from its first bytes;
// the name and type only decide what the bytes leave open.
export function kindOf(head, name = "", type = "") {
    const ext = extension(name);
    type = type.toLowerCase();
    if (sniffFormat(head, name, type))
        return "image";
    const fromBytes = media(head, ext, type);
    if (fromBytes)
        return fromBytes;
    if (VIDEO_EXT.has(ext) || type.startsWith("video/"))
        return "video";
    if (AUDIO_EXT.has(ext) || type.startsWith("audio/"))
        return "audio";
    if (IMAGE_EXT.has(ext) || type.startsWith("image/"))
        return "image";
    return "unknown";
}
export async function readHead(file) {
    return new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
}
// The kind of a chosen file, from its first bytes, its name and its type.
export async function fileKind(file) {
    return kindOf(await readHead(file), file.name, file.type);
}
