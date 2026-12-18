import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../server.mjs", import.meta.url));
let child;
let base;

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitUntilUp() {
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${base}/`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error("server did not start");
}

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port) },
    stdio: "ignore",
  });
  await waitUntilUp();
});

after(() => child.kill());

const post = (body, { raw = false } = {}) =>
  fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ? body : JSON.stringify(body),
  });

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

// --- Сбои модели → manual_review (основной сценарий задачи) ---

for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`сбой модели ${marker} даёт 200 manual_review`, async () => {
    const reply = await post({ text: `Вопрос по доставке ${marker}` });
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), MANUAL_REVIEW);
  });
}

test("таймаут модели: manual_review быстрее 800 мс (лимит 300 мс, имитатор ждёт 1200 мс)", async () => {
  const started = Date.now();
  const reply = await post({ text: "Вопрос [timeout]" });
  const elapsed = Date.now() - started;
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), MANUAL_REVIEW);
  assert.ok(elapsed < 800, `ответ занял ${elapsed} мс, ожидали < 800`);
});

// --- Успех ---

test("корректный ответ модели даёт 200 ready с темой и черновиком", async () => {
  const reply = await post({ text: "Сколько стоит доставка?" });
  assert.equal(reply.status, 200);
  const body = await reply.json();
  assert.equal(body.status, "ready");
  assert.ok(["delivery", "pricing", "other"].includes(body.topic));
  assert.equal(typeof body.draft, "string");
  assert.notEqual(body.draft.trim(), "");
});

// --- Невалидный ввод → 400 ---

const invalidCases = {
  "пустая строка": () => post({ text: "" }),
  "строка из пробелов": () => post({ text: "   \n\t " }),
  "поле text отсутствует": () => post({}),
  "text — число": () => post({ text: 123 }),
  "text — null": () => post({ text: null }),
  "text — объект": () => post({ text: { a: 1 } }),
  "тело — null": () => post("null", { raw: true }),
  "тело — массив": () => post("[]", { raw: true }),
  "битый JSON": () => post("{not json", { raw: true }),
  "пустое тело": () => post("", { raw: true }),
};

for (const [name, send] of Object.entries(invalidCases)) {
  test(`невалидный ввод (${name}) даёт 400 invalid_input`, async () => {
    const reply = await send();
    assert.equal(reply.status, 400);
    assert.deepEqual(await reply.json(), { status: "invalid_input" });
  });
}
