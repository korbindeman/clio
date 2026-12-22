import { shareImage } from "../share.js";
// The browser makes an uploaded photo's display sizes, link preview and
// placeholder, so the Worker never decodes images. The server half is
// receiveImageUpload (imageUpload.ts).
class HttpError extends Error {
    status;
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
// One request, with upload progress. Resolves with the response's JSON.
function request(method, path, body, { timeout = 120000, progress } = {}) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, path);
        xhr.timeout = timeout;
        xhr.upload.onprogress = (event) => {
            if (event.lengthComputable)
                progress?.(event.loaded, event.total);
        };
        xhr.onerror = () => reject(new HttpError("Upload interrupted. Check your connection and try again.", 0));
        xhr.ontimeout = () => reject(new HttpError("Upload timed out. Please try again.", 0));
        xhr.onload = () => {
            try {
                const data = JSON.parse(xhr.responseText);
                if (xhr.status >= 200 && xhr.status < 300)
                    resolve(data);
                else
                    reject(new HttpError(data.error || "Upload failed. Please sign in again if your session expired.", xhr.status));
            }
            catch {
                reject(new HttpError("Upload failed. Your session may have expired; sign in again.", xhr.status));
            }
        };
        xhr.send(body);
    });
}
const percent = (value) => `Uploading ${Math.min(100, Math.floor(value * 100))}%`;
function send(path, form, progress) {
    return request("POST", path, form, {
        progress: (loaded, total) => progress(percent(loaded / total)),
    });
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Stores `file` as it is, any type and size, through `route`, the site's
// receiveOriginal (originals.ts), and resolves with its key. Parts go up a
// few at a time; a part that fails for the connection or the server is sent
// again. `progress` gets the bytes sent so far.
export async function uploadOriginal(route, file, progress = () => { }) {
    const start = await request("POST", route, JSON.stringify({ action: "start", name: file.name, size: file.size, type: file.type }));
    const { key, uploadId, partSize } = start;
    const count = Math.max(1, Math.ceil(file.size / partSize));
    const sent = new Array(count).fill(0);
    const parts = [];
    let next = 0;
    const query = (part) => `${route}?${new URLSearchParams({ key, uploadId, part: String(part) })}`;
    async function sendPart(index) {
        const body = file.slice(index * partSize, Math.min(file.size, (index + 1) * partSize));
        for (let attempt = 1;; attempt++) {
            try {
                const { etag } = await request("PUT", query(index + 1), body, {
                    timeout: 300000,
                    progress: (loaded) => {
                        sent[index] = loaded;
                        progress(sent.reduce((a, b) => a + b, 0));
                    },
                });
                sent[index] = body.size;
                parts.push({ partNumber: index + 1, etag });
                return;
            }
            catch (error) {
                sent[index] = 0;
                const retry = error instanceof HttpError && (error.status === 0 || error.status >= 500);
                if (!retry || attempt === 3)
                    throw error;
                await wait(attempt * 2000);
            }
        }
    }
    try {
        await Promise.all(Array.from({ length: Math.min(3, count) }, async () => {
            while (next < count)
                await sendPart(next++);
        }));
        parts.sort((a, b) => a.partNumber - b.partNumber);
        const done = await request("POST", route, JSON.stringify({ action: "complete", key, uploadId, parts }));
        progress(file.size);
        return done.key;
    }
    catch (error) {
        request("POST", route, JSON.stringify({ action: "abort", key, uploadId })).catch(() => { });
        throw error;
    }
}
// Removes an original that uploadOriginal stored but no image kept, e.g.
// when the image itself could not be saved. The server keeps originals that
// an image uses.
export function discardOriginal(route, key) {
    return request("POST", route, JSON.stringify({ action: "discard", key })).then(() => { }, () => { });
}
async function draw(bitmap, width, height, type, quality) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context)
        throw new Error("Your browser could not prepare the photo.");
    if (type === "image/jpeg") {
        // JPEG has no transparency: a cut-out PNG gets white, not black.
        context.fillStyle = "#fff";
        context.fillRect(0, 0, width, height);
    }
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not prepare the photo."))), type, quality));
    canvas.width = canvas.height = 0;
    return blob;
}
// Safari cannot encode WebP from a canvas: it silently makes a PNG instead,
// which made every display size several megabytes. Those browsers send JPEG.
let webp;
function encodesWebp() {
    webp ??= new Promise((resolve) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        canvas.toBlob((b) => resolve(b?.type === "image/webp"), "image/webp", 0.8);
    });
    return webp;
}
// iOS Safari refuses canvases above ~16.7 million pixels.
const MAX_CANVAS = 16_000_000;
// Originals the server keeps as they are: a common format under this size.
const KEEP_ORIGINAL = 20 * 1024 * 1024;
const SERVER_TYPES = ["image/jpeg", "image/png", "image/webp"];
async function decodeNative(file) {
    try {
        return { bitmap: await createImageBitmap(file), reduced: false };
    }
    catch {
        // Very large photos can fail at full size: decode a smaller copy.
        try {
            const bitmap = await createImageBitmap(file, {
                resizeWidth: 4000,
                resizeQuality: "high",
            });
            return { bitmap, reduced: true };
        }
        catch {
            throw new Error(`${file.name}: this browser can't open that photo. Export it as a JPEG and try again.`);
        }
    }
}
// The original to keep, and its size. Anything the server can't store as it
// is (HEIC, AVIF, huge files or dimensions) is redrawn as a high-quality JPEG
// in the browser, so any photo the browser can open can be uploaded.
async function prepareOriginal(file, bitmap, reduced, alpha) {
    const pixels = bitmap.width * bitmap.height;
    const keep = !reduced &&
        SERVER_TYPES.includes(file.type) &&
        file.size <= KEEP_ORIGINAL &&
        pixels <= 100_000_000;
    if (keep)
        return { blob: file, width: bitmap.width, height: bitmap.height, name: file.name };
    const scale = Math.min(1, Math.sqrt(MAX_CANVAS / pixels));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const base = file.name.replace(/\.[^.]*$/, "");
    if (alpha) {
        // Cut-outs keep their transparency: WebP where the browser can, else PNG,
        // which is lossless, so only a smaller size makes it smaller.
        const type = (await encodesWebp()) ? "image/webp" : "image/png";
        for (const factor of [1, 0.75, 0.5, 0.35]) {
            const w = Math.max(1, Math.round(width * factor));
            const h = Math.max(1, Math.round(height * factor));
            const blob = await draw(bitmap, w, h, type, 0.92);
            if (blob.size <= KEEP_ORIGINAL)
                return { blob, width: w, height: h, name: `${base}.${type === "image/png" ? "png" : "webp"}` };
        }
    }
    else
        for (const quality of [0.92, 0.85, 0.75]) {
            const blob = await draw(bitmap, width, height, "image/jpeg", quality);
            if (blob.size <= KEEP_ORIGINAL)
                return { blob, width, height, name: `${base}.jpg` };
        }
    throw new Error(`${file.name} is too detailed to upload. Try a smaller export.`);
}
const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not prepare the photo."));
    reader.readAsDataURL(blob);
});
// Any image the browser can open. Sites filter files with `isImageFile`.
export const IMAGE_TYPES = "image/*,.heic,.heif,.avif";
export const isImageFile = (file) => file.type.startsWith("image/") || /\.(heic|heif|avif)$/i.test(file.name);
// Sends the original and its display sizes to `path` (an admin API route),
// with `fields` as extra form fields. Resolves with the route's JSON.
export async function uploadImage(path, file, revision, progress = () => { }, fields = {}, { alpha = false, decode, originals } = {}) {
    if (!decode && !isImageFile(file))
        throw new Error(`${file.name}: choose a photo.`);
    progress("Preparing…");
    const { bitmap, reduced } = decode ? await decode(file, progress) : await decodeNative(file);
    const form = new FormData();
    form.append("revision", String(revision));
    for (const [name, value] of Object.entries(fields))
        form.append(name, value);
    let width = bitmap.width;
    let height = bitmap.height;
    try {
        progress("Preparing…");
        if (!originals) {
            const original = await prepareOriginal(file, bitmap, reduced, alpha);
            ({ width, height } = original);
            form.append("original", original.blob, original.name);
        }
        const variantType = (await encodesWebp())
            ? "image/webp"
            : alpha
                ? "image/png"
                : "image/jpeg";
        const extension = variantType.slice("image/".length).replace("jpeg", "jpg");
        const sized = (w) => Math.max(1, Math.round((height * w) / width));
        for (const w of [...new Set([320, 640, 960, 1440, 1920, 2560].map((n) => Math.min(n, width)))])
            form.append(String(w), await draw(bitmap, w, sized(w), variantType, 0.82), `${w}.${extension}`);
        const share = shareImage("", width, height);
        form.append("share", await draw(bitmap, share.width, share.height, "image/jpeg", 0.82), "share.jpg");
        // A tiny blurred stand-in; PNG needs fewer pixels to stay small.
        let placeholder = "";
        for (const w of [24, 16, 10]) {
            placeholder = await blobToDataUrl(await draw(bitmap, w, sized(w), variantType, 0.4));
            if (placeholder.length <= 2000)
                break;
        }
        form.append("placeholder", placeholder);
    }
    finally {
        bitmap.close();
    }
    if (!originals)
        return send(path, form, progress);
    // The original first, then the display sizes: one progress over both.
    let copies = 0;
    for (const value of form.values())
        copies += typeof value === "string" ? value.length : value.size;
    const total = file.size + copies;
    const key = await uploadOriginal(originals, file, (loaded) => progress(percent(loaded / total)));
    form.append("originalKey", key);
    form.append("width", String(width));
    form.append("height", String(height));
    try {
        return await request("POST", path, form, {
            progress: (loaded, size) => progress(percent((file.size + loaded) / (file.size + size))),
        });
    }
    catch (error) {
        await discardOriginal(originals, key);
        throw error;
    }
}
