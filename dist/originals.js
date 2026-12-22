import { ORIGINAL_KEY, originalInUse, readLimited } from "./upload.js";
// An original of any type and size (camera RAW, TIFF, Photoshop, HEIC, PDF…)
// goes to the private bucket as it is, before the image itself, in parts:
// a Worker takes request bodies up to 100 MB, and a failed part is sent
// again instead of the whole file. The browser half is uploadOriginal
// (admin/uploadImage.ts); the image form then names the stored original
// (`originalKey`) instead of carrying it, and readImageForm checks it.
//
//   POST {action: "start", name, size, type}     -> {key, uploadId, partSize}
//   PUT  ?key=&uploadId=&part=N   (the part)     -> {part, etag}
//   POST {action: "complete", key, uploadId, parts: [{partNumber, etag}]} -> {key, size}
//   POST {action: "abort", key, uploadId}        (a failed or cancelled upload)
//   POST {action: "discard", key}                (an original no image uses)
export const MAX_ORIGINAL = 2 * 1024 * 1024 * 1024;
// R2 needs every part but the last to be the same size, at least 5 MiB,
// and at most 10,000 parts.
export const PART_SIZE = 8 * 1024 * 1024;
const MAX_PARTS = 10_000;
const MAX_PART = 64 * 1024 * 1024;
class Refusal extends Error {
}
const refuse = (message) => {
    throw new Refusal(message);
};
export const partSizeFor = (size) => Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS / (1024 * 1024)) * 1024 * 1024);
const extensionOf = (name) => /\.([a-z0-9]{1,10})$/i.exec(name)?.[1].toLowerCase() ?? "bin";
const contentTypeOf = (type) => typeof type === "string" && /^[\w.+-]{1,64}\/[\w.+-]{1,128}$/.test(type) ? type : "application/octet-stream";
// Downloads from the bucket keep the file's own name (RFC 6266).
const disposition = (name) => `attachment; filename*=UTF-8''${encodeURIComponent(name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200) || "original").replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
const formatSize = (bytes) => `${Math.round(bytes / (1024 * 1024 * 1024))} GB`;
function uploadOf(env, key, uploadId) {
    if (typeof key !== "string" || !ORIGINAL_KEY.test(key))
        refuse("The original's upload was lost. Upload the file again.");
    if (typeof uploadId !== "string" || !uploadId || uploadId.length > 1024)
        refuse("The original's upload was lost. Upload the file again.");
    return env.CMS_ORIGINALS.resumeMultipartUpload(key, uploadId);
}
async function receive(request, env, maxSize) {
    if (request.method === "PUT") {
        const url = new URL(request.url);
        const part = Number(url.searchParams.get("part"));
        if (!Number.isSafeInteger(part) || part < 1 || part > MAX_PARTS)
            refuse("That part of the original is invalid.");
        const upload = uploadOf(env, url.searchParams.get("key"), url.searchParams.get("uploadId"));
        const bytes = await readLimited(request, MAX_PART);
        if (!bytes?.length)
            refuse("That part of the original is empty or too large.");
        const uploaded = await upload.uploadPart(part, bytes);
        return Response.json({ part: uploaded.partNumber, etag: uploaded.etag });
    }
    if (request.method !== "POST")
        return new Response(null, { status: 405, headers: { Allow: "POST, PUT" } });
    const text = await readLimited(request, 2 * 1024 * 1024);
    let body = {};
    try {
        body = JSON.parse(new TextDecoder().decode(text ?? new Uint8Array()));
    }
    catch { }
    if (!body || typeof body !== "object")
        body = {};
    switch (body.action) {
        case "start": {
            const name = typeof body.name === "string" ? body.name : "";
            const size = Number(body.size);
            if (!Number.isSafeInteger(size) || size < 1)
                refuse(`${name || "This file"} is empty.`);
            if (size > maxSize)
                refuse(`${name || "This file"} is larger than ${formatSize(maxSize)}. Export a smaller copy.`);
            const key = `originals/${crypto.randomUUID()}.${extensionOf(name)}`;
            const upload = await env.CMS_ORIGINALS.createMultipartUpload(key, {
                httpMetadata: { contentType: contentTypeOf(body.type), contentDisposition: disposition(name) },
            });
            return Response.json({ key, uploadId: upload.uploadId, partSize: partSizeFor(size) });
        }
        case "complete": {
            const upload = uploadOf(env, body.key, body.uploadId);
            const parts = Array.isArray(body.parts) ? body.parts : [];
            if (!parts.length ||
                parts.length > MAX_PARTS ||
                !parts.every((p) => p &&
                    Number.isSafeInteger(p.partNumber) &&
                    p.partNumber >= 1 &&
                    p.partNumber <= MAX_PARTS &&
                    typeof p.etag === "string" &&
                    p.etag.length <= 256))
                refuse("The original's upload was lost. Upload the file again.");
            const object = await upload.complete(parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
            if (object.size > maxSize) {
                await env.CMS_ORIGINALS.delete(object.key);
                refuse(`The original is larger than ${formatSize(maxSize)}. Export a smaller copy.`);
            }
            return Response.json({ key: object.key, size: object.size });
        }
        case "abort": {
            try {
                await uploadOf(env, body.key, body.uploadId).abort();
            }
            catch (error) {
                if (error instanceof Refusal)
                    throw error;
                // Already completed, aborted or expired: nothing is left to remove.
            }
            return Response.json({ ok: true });
        }
        case "discard": {
            const key = body.key;
            if (typeof key !== "string" || !ORIGINAL_KEY.test(key))
                refuse("That original doesn't exist.");
            // An original an image keeps is removed with the image, never here.
            if (!(await originalInUse(env.CMS_DB, key)))
                await env.CMS_ORIGINALS.delete(key);
            return Response.json({ ok: true });
        }
    }
    return refuse("Unknown original upload step.");
}
// The site's admin route, e.g. src/cms/pages/api/admin/originals.ts:
//   export const POST: APIRoute = ({ request }) => receiveOriginal(request);
//   export const PUT = POST;
export async function receiveOriginal(request, { env, maxSize = MAX_ORIGINAL } = {}) {
    try {
        env ??= (await import("./login.js")).cmsEnv();
        return await receive(request, env, maxSize);
    }
    catch (error) {
        if (error instanceof Refusal)
            return Response.json({ error: error.message }, { status: 400 });
        console.error(JSON.stringify({ event: "cms_original_upload_error", error: String(error) }));
        return Response.json({ error: "The original could not be stored. Please try again." }, { status: 500 });
    }
}
