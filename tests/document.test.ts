import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { compileModule } from "svelte/compiler";

// The admin document (the built one), compiled as Svelte compiles it for the browser, with
// fetch standing in for the server.
async function loadDocument() {
  const source = readFileSync(new URL("../dist/admin/document.svelte.js", import.meta.url), "utf8")
    .replace(/^import .*uploadImage.*$/m, "const uploadImage = () => { throw new Error('not here'); };");
  const { js } = compileModule(source, { generate: "client", filename: "document.svelte.js" });
  // The compiled module imports "svelte/internal/client"; resolve it from here.
  const internal = import.meta.resolve("svelte/internal/client");
  const code = js.code.replaceAll(/(["'])svelte\/internal\/client\1/g, JSON.stringify(internal));
  return (await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))).EditableDocument;
}

test("a save cut off by leaving the page never rejects, and later saves still run", async () => {
  const EditableDocument = await loadDocument();
  const puts: unknown[] = [];
  let failNext = true;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      puts.push(JSON.parse(String(init.body)));
      if (failNext) {
        failNext = false;
        throw new TypeError("Load failed");
      }
    }
    const draft = init?.body ? JSON.parse(String(init.body)).draft : { n: 0 };
    return new Response(JSON.stringify({ draft, revision: puts.length + 1, publishedAt: null, hasChanges: true }));
  }) as typeof fetch;
  const doc = new EditableDocument("things", "/api/admin/things", "/api/admin/publish-document");
  await doc.load();
  doc.change((d: { n: number }) => (d.n = 1), 10_000);
  await doc.flush(); // the PUT fails, as when a navigation cancels it
  assert.equal(doc.saveState, "error");
  assert.match(doc.error, /Load failed/);
  doc.change((d: { n: number }) => (d.n = 2), 0);
  await new Promise((r) => setTimeout(r, 20));
  await doc.flush();
  assert.equal(doc.saveState, "saved", "the next change saves");
  assert.equal(doc.error, "");
  assert.deepEqual((puts.at(-1) as { draft: unknown }).draft, { n: 2 });
});

test("a change made while a save is on its way is kept and saved next", async () => {
  const EditableDocument = await loadDocument();
  const puts: { draft: { n: number } }[] = [];
  let answer: (() => void) | undefined;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method === "PUT") {
      puts.push(body);
      // The first save waits until the test lets it through.
      if (puts.length === 1) await new Promise<void>((r) => (answer = r));
    }
    const draft = body ? body.draft : { n: 0 };
    return new Response(JSON.stringify({ draft, revision: puts.length + 1, publishedAt: null, hasChanges: true }));
  }) as typeof fetch;
  const doc = new EditableDocument("things", "/api/admin/things", "/api/admin/publish-document");
  await doc.load();
  doc.change((d: { n: number }) => (d.n = 1), 0);
  while (!answer) await new Promise((r) => setTimeout(r, 1));
  // Undo while the first save is still on its way.
  doc.undo();
  assert.deepEqual(doc.draft, { n: 0 });
  answer();
  await new Promise((r) => setTimeout(r, 20));
  await doc.flush();
  assert.deepEqual(doc.draft, { n: 0 }, "the server's answer doesn't overwrite the newer change");
  assert.deepEqual(puts.at(-1)?.draft, { n: 0 }, "the newer change is saved");
  assert.equal(doc.dirty, false);
  assert.equal(doc.saveState, "saved");
});
