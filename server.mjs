import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

const MODEL_TIMEOUT_MS = 300;
const MAX_BODY_BYTES = 64 * 1024;
const TOPICS = new Set(["delivery", "pricing", "other"]);
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

// Возвращает text или null, если ввод некорректен.
async function readText(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const text = body?.text;
    return typeof text === "string" && text.trim() !== "" ? text : null;
  } catch {
    return null;
  }
}

// Граница доверия к AI: принимаем только JSON с допустимой темой и непустым черновиком.
function validateModelOutput(raw) {
  try {
    const { topic, draft } = JSON.parse(raw);
    if (!TOPICS.has(topic)) return null;
    if (typeof draft !== "string" || draft.trim() === "") return null;
    return { topic, draft: draft.trim() };
  } catch {
    return null;
  }
}

async function askModel(text) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("model timeout"));
    }, MODEL_TIMEOUT_MS);
  });
  const call = classify(text, { signal: controller.signal });
  call.catch(() => {}); // после таймаута отклонение вызова не должно стать unhandled
  try {
    const valid = validateModelOutput(await Promise.race([call, timeout]));
    return valid ? { status: "ready", ...valid } : MANUAL_REVIEW;
  } catch {
    return MANUAL_REVIEW;
  } finally {
    clearTimeout(timer);
  }
}

async function handleTriage(request, response) {
  const text = await readText(request);
  if (text === null) return json(response, 400, { status: "invalid_input" });
  return json(response, 200, await askModel(text));
}

createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
    return;
  }
  if (request.method !== "POST" || request.url !== "/api/triage") {
    return json(response, 404, { status: "not_found" });
  }
  try {
    await handleTriage(request, response);
  } catch {
    json(response, 500, { status: "server_error" });
  }
}).listen(Number(process.env.PORT || 3000), "127.0.0.1");
