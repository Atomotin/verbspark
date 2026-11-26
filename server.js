const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

loadEnvFile(path.join(__dirname, ".env"));

const PORT = Number(process.env.PORT || 3000);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5-mini";
const OPENAI_REASONING_EFFORT = process.env.OPENAI_REASONING_EFFORT || "low";
const DATA_DIR = path.join(__dirname, "data");
const AUTH_STORE_PATH = path.join(DATA_DIR, "auth-store.json");
const SESSION_COOKIE_NAME = "verbspark_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;
const MAX_STATE_BYTES = 250000;
const MEMORY_WEAKNESS_TAGS = [
  "connector",
  "punctuation",
  "past_tense",
  "follow_up",
  "specificity",
  "length",
  "keyword",
  "structure",
  "capitalization",
  "agreement",
];
const MEMORY_STRENGTH_TAGS = ["detail", "structure", "vocabulary", "clarity", "confidence", "follow_up", "connector"];
const STATIC_FILES = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/roadmap", "roadmap.html"],
  ["/roadmap.html", "roadmap.html"],
  ["/practice", "practice.html"],
  ["/practice.html", "practice.html"],
  ["/plan", "plan.html"],
  ["/plan.html", "plan.html"],
  ["/styles.css", "styles.css"],
  ["/i18n.js", "i18n.js"],
  ["/app.js", "app.js"],
  ["/README.md", "README.md"],
]);
let storeWriteChain = Promise.resolve();

const FEEDBACK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "scores", "strengths", "improvements", "rewrite", "next_step", "memory_update"],
  properties: {
    summary: { type: "string" },
    scores: {
      type: "object",
      additionalProperties: false,
      required: ["clarity", "grammar", "vocabulary"],
      properties: {
        clarity: { type: "integer", minimum: 35, maximum: 98 },
        grammar: { type: "integer", minimum: 35, maximum: 98 },
        vocabulary: { type: "integer", minimum: 35, maximum: 98 },
      },
    },
    strengths: {
      type: "array",
      minItems: 2,
      maxItems: 4,
      items: { type: "string" },
    },
    improvements: {
      type: "array",
      minItems: 2,
      maxItems: 4,
      items: { type: "string" },
    },
    rewrite: { type: "string" },
    next_step: { type: "string" },
    memory_update: {
      type: "object",
      additionalProperties: false,
      required: ["focus_tag", "weakness_tags", "strength_tags", "coach_note", "recommended_drill"],
      properties: {
        focus_tag: { type: "string", enum: MEMORY_WEAKNESS_TAGS },
        weakness_tags: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: { type: "string", enum: MEMORY_WEAKNESS_TAGS },
        },
        strength_tags: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: { type: "string", enum: MEMORY_STRENGTH_TAGS },
        },
        coach_note: { type: "string" },
        recommended_drill: { type: "string" },
      },
    },
  },
};

function createServer() {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
      const session = await getRequestSession(request);

      if (request.method === "POST" && url.pathname === "/api/auth/register") {
        const payload = await readJsonBody(request);
        const authInput = validateAuthCredentials(payload);
        const authResult = await registerUser(authInput);

        return sendJson(
          response,
          201,
          {
            ok: true,
            user: publicUser(authResult.user),
          },
          {
            "Set-Cookie": createSessionCookie(authResult.token),
          }
        );
      }

      if (request.method === "POST" && url.pathname === "/api/auth/login") {
        const payload = await readJsonBody(request);
        const authInput = validateAuthCredentials(payload, { allowDisplayName: false });
        const authResult = await loginUser(authInput);

        return sendJson(
          response,
          200,
          {
            ok: true,
            user: publicUser(authResult.user),
          },
          {
            "Set-Cookie": createSessionCookie(authResult.token),
          }
        );
      }

      if (request.method === "POST" && url.pathname === "/api/auth/logout") {
        await logoutUser(session.token);
        return sendJson(
          response,
          200,
          { ok: true },
          {
            "Set-Cookie": createExpiredSessionCookie(),
          }
        );
      }

      if (request.method === "GET" && url.pathname === "/api/auth/session") {
        return sendJson(response, 200, {
          ok: true,
          authenticated: Boolean(session.user),
          user: session.user ? publicUser(session.user) : null,
        });
      }

      if (request.method === "GET" && url.pathname === "/api/config") {
        return sendJson(response, 200, {
          ok: true,
          provider: OPENAI_API_KEY ? "openai" : "local",
          hasOpenAIKey: Boolean(OPENAI_API_KEY),
          model: OPENAI_MODEL,
          reasoningEffort: supportsReasoning(OPENAI_MODEL) ? OPENAI_REASONING_EFFORT : null,
          recommendedBestModel: "gpt-5.4",
        });
      }

      if (request.method === "GET" && url.pathname === "/api/state") {
        requireAuthenticatedUser(session);
        return sendJson(response, 200, {
          ok: true,
          state: cloneSerializableValue(session.user.appState),
          updatedAt: Number(session.user.appStateUpdatedAt) || 0,
        });
      }

      if (request.method === "PUT" && url.pathname === "/api/state") {
        requireAuthenticatedUser(session);
        const payload = await readJsonBody(request);
        const nextState = sanitizeStoredAppState(payload?.state);
        const requestedUpdatedAt = normalizeUpdatedAt(payload?.updatedAt);
        const persisted = await saveUserState(session.user.id, nextState, requestedUpdatedAt);

        return sendJson(response, 200, {
          ok: true,
          updatedAt: persisted.updatedAt,
        });
      }

      if (request.method === "POST" && url.pathname === "/api/feedback") {
        const payload = await readJsonBody(request);
        validateFeedbackRequest(payload);

        if (!OPENAI_API_KEY) {
          return sendJson(response, 503, {
            ok: false,
            error: "OPENAI_API_KEY is missing. Add it to .env to enable live AI feedback.",
            fallbackAvailable: true,
          });
        }

        const feedback = await createTutorFeedback(payload);
        return sendJson(response, 200, {
          ok: true,
          provider: "openai",
          model: OPENAI_MODEL,
          feedback,
        });
      }

      if (request.method === "GET" && STATIC_FILES.has(url.pathname)) {
        const filename = STATIC_FILES.get(url.pathname);
        return sendFile(response, path.join(__dirname, filename));
      }

      return sendJson(response, 404, { ok: false, error: "Not found" });
    } catch (error) {
      return sendJson(response, error.statusCode || 500, {
        ok: false,
        error: error.expose ? error.message : "Internal server error",
      });
    }
  });
}

async function registerUser({ email, password, displayName }) {
  return mutateAuthStore((store) => {
    const existing = store.users.find((user) => user.email === email);
    if (existing) {
      throw exposeError("An account with this email already exists.", 409);
    }

    const now = Date.now();
    const passwordRecord = createPasswordRecord(password);
    const user = {
      id: crypto.randomUUID(),
      email,
      displayName,
      passwordSalt: passwordRecord.salt,
      passwordHash: passwordRecord.hash,
      createdAt: now,
      updatedAt: now,
      appState: null,
      appStateUpdatedAt: 0,
    };
    const token = createSessionToken();

    pruneExpiredSessions(store);
    store.users.push(user);
    store.sessions.push(createSessionRecord(user.id, token));

    return { user, token };
  });
}

async function loginUser({ email, password }) {
  return mutateAuthStore((store) => {
    pruneExpiredSessions(store);
    const user = store.users.find((entry) => entry.email === email);
    if (!user || !verifyPassword(password, user.passwordSalt, user.passwordHash)) {
      throw exposeError("Incorrect email or password.", 401);
    }

    const token = createSessionToken();
    store.sessions.push(createSessionRecord(user.id, token));
    user.updatedAt = Date.now();

    return { user, token };
  });
}

async function logoutUser(token) {
  if (!token) {
    return;
  }

  await mutateAuthStore((store) => {
    pruneExpiredSessions(store);
    store.sessions = store.sessions.filter((session) => session.token !== token);
    return null;
  });
}

async function saveUserState(userId, nextState, requestedUpdatedAt) {
  return mutateAuthStore((store) => {
    const user = store.users.find((entry) => entry.id === userId);
    if (!user) {
      throw exposeError("Authenticated user was not found.", 401);
    }

    const updatedAt = Math.max(requestedUpdatedAt, Date.now());
    user.appState = nextState;
    user.appStateUpdatedAt = updatedAt;
    user.updatedAt = Date.now();

    return { updatedAt };
  });
}

async function getRequestSession(request) {
  const cookies = parseCookies(request.headers.cookie || "");
  const token = String(cookies[SESSION_COOKIE_NAME] || "").trim();
  if (!token) {
    return { token: "", user: null };
  }

  const store = await readAuthStore();
  const session = store.sessions.find((entry) => entry.token === token);
  if (!session || session.expiresAt <= Date.now()) {
    return { token, user: null };
  }

  const user = store.users.find((entry) => entry.id === session.userId) || null;
  return { token, user };
}

function requireAuthenticatedUser(session) {
  if (!session?.user) {
    throw exposeError("Sign in first.", 401);
  }
}

async function readAuthStore() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const raw = await fs.readFile(AUTH_STORE_PATH, "utf8");
    return normalizeAuthStore(JSON.parse(raw));
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return createEmptyAuthStore();
  }
}

async function writeAuthStore(store) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(AUTH_STORE_PATH, JSON.stringify(store, null, 2), "utf8");
}

function mutateAuthStore(mutator) {
  storeWriteChain = storeWriteChain
    .catch(() => null)
    .then(async () => {
      const store = await readAuthStore();
      const result = await mutator(store);
      await writeAuthStore(store);
      return result;
    });

  return storeWriteChain;
}

function createEmptyAuthStore() {
  return {
    users: [],
    sessions: [],
  };
}

function normalizeAuthStore(store) {
  return {
    users: Array.isArray(store?.users) ? store.users : [],
    sessions: Array.isArray(store?.sessions) ? store.sessions : [],
  };
}

function parseCookies(header) {
  const cookies = {};
  for (const item of String(header || "").split(";")) {
    const index = item.indexOf("=");
    if (index === -1) {
      continue;
    }
    const key = item.slice(0, index).trim();
    const value = item.slice(index + 1).trim();
    if (!key) {
      continue;
    }
    cookies[key] = decodeURIComponent(value);
  }
  return cookies;
}

function createSessionCookie(token) {
  return serializeCookie(SESSION_COOKIE_NAME, token, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

function createExpiredSessionCookie() {
  return serializeCookie(SESSION_COOKIE_NAME, "", {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    maxAge: 0,
  });
}

function serializeCookie(name, value, options = {}) {
  const segments = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) {
    segments.push(`Max-Age=${Math.max(0, Number(options.maxAge) || 0)}`);
  }
  if (options.path) {
    segments.push(`Path=${options.path}`);
  }
  if (options.httpOnly) {
    segments.push("HttpOnly");
  }
  if (options.sameSite) {
    segments.push(`SameSite=${options.sameSite}`);
  }
  return segments.join("; ");
}

function validateAuthCredentials(payload, options = {}) {
  if (!payload || typeof payload !== "object") {
    throw exposeError("Auth payload must be an object.", 400);
  }

  const email = normalizeEmail(payload.email);
  const password = String(payload.password || "");
  const displayName = String(payload.displayName || "").trim().slice(0, 40);
  const allowDisplayName = options.allowDisplayName !== false;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw exposeError("Enter a valid email address.", 400);
  }

  if (password.length < 8 || password.length > 128) {
    throw exposeError("Password must be between 8 and 128 characters.", 400);
  }

  if (allowDisplayName && displayName.length > 40) {
    throw exposeError("Display name is too long.", 400);
  }

  return { email, password, displayName };
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function createPasswordRecord(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 64, "sha512").toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const actualHash = crypto.pbkdf2Sync(password, salt, 120000, 64, "sha512").toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actualHash, "hex"), Buffer.from(expectedHash, "hex"));
}

function createSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

function createSessionRecord(userId, token) {
  const now = Date.now();
  return {
    token,
    userId,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
}

function pruneExpiredSessions(store) {
  const now = Date.now();
  store.sessions = store.sessions.filter((session) => session.expiresAt > now);
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName || "",
  };
}

function sanitizeStoredAppState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw exposeError("state must be a plain object.", 400);
  }

  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") > MAX_STATE_BYTES) {
    throw exposeError("state payload is too large.", 413);
  }

  const parsed = JSON.parse(json);
  const allowedKeys = [
    "profile",
    "assessment",
    "progress",
    "coach",
    "writing",
    "vocab",
    "tasks",
    "preferences",
    "memory",
    "onboarding",
    "meta",
  ];

  return allowedKeys.reduce((accumulator, key) => {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
      accumulator[key] = parsed[key];
    }
    return accumulator;
  }, {});
}

function normalizeUpdatedAt(value) {
  const updatedAt = Number(value);
  return Number.isFinite(updatedAt) && updatedAt > 0 ? Math.round(updatedAt) : Date.now();
}

function cloneSerializableValue(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value));
}

async function createTutorFeedback(payload) {
  const locale = normalizeLocale(payload.locale);
  const interfaceLanguage = localeDisplayName(locale);
  const memorySnapshot = sanitizeMemorySnapshot(payload.memorySnapshot);
  const instructions = [
    "You are VerbSpark AI, a direct and high-signal English tutor.",
    `Write summary, strengths, improvements, and next_step in ${interfaceLanguage}.`,
    "Keep rewrite fully in natural English.",
    `For memory_update.focus_tag and memory_update.weakness_tags use only these exact weakness tags: ${MEMORY_WEAKNESS_TAGS.join(", ")}.`,
    `For memory_update.strength_tags use only these exact strength tags: ${MEMORY_STRENGTH_TAGS.join(", ")}.`,
    "Use the memory tags in English snake_case exactly as provided.",
    "Be specific, practical, and concise.",
    "Focus on communication quality, not academic perfection.",
    "If learner memory is provided, personalize the advice and do not just repeat the same generic correction.",
    "Respect the requested mode: speaking feedback should sound conversational, writing feedback should sound editorial.",
    "The rewrite must keep the learner's meaning but make it sound stronger and more natural.",
    "Do not mention that you are an AI model.",
    "Return valid JSON only.",
  ].join(" ");

  const prompt = [
    `Mode: ${payload.mode}`,
    `Goal track: ${payload.goal}`,
    `Interface language: ${interfaceLanguage}`,
    `Learner name: ${payload.learnerName || "Learner"}`,
    `Scenario prompt: ${payload.prompt}`,
    ...(memorySnapshot.reviewedSessions > 0
      ? [
          "Learner memory snapshot:",
          `- reviewed sessions: ${memorySnapshot.reviewedSessions}`,
          `- current focus tag: ${memorySnapshot.focusTag || "none"}`,
          `- top weaknesses: ${memorySnapshot.topWeaknesses.join(", ") || "none"}`,
          `- top strengths: ${memorySnapshot.topStrengths.join(", ") || "none"}`,
          `- last coach note: ${memorySnapshot.lastCoachNote || "none"}`,
          `- last recommended drill: ${memorySnapshot.lastRecommendedDrill || "none"}`,
        ]
      : []),
    "Learner answer:",
    payload.answer,
    "",
    "Return:",
    "- summary: one sentence diagnosis",
    "- scores: clarity, grammar, vocabulary",
    "- strengths: 2 to 4 short points",
    "- improvements: 2 to 4 short points",
    "- rewrite: a stronger version of the learner answer",
    "- next_step: one concrete next drill or follow-up challenge",
    "- memory_update.focus_tag: the main recurring weakness to track",
    "- memory_update.weakness_tags: 1 to 4 recurring weakness tags",
    "- memory_update.strength_tags: 1 to 3 strength tags",
    "- memory_update.coach_note: one short coach memory note for future sessions",
    "- memory_update.recommended_drill: one short personalized drill based on the memory",
  ].join("\n");

  const requestBody = {
    model: OPENAI_MODEL,
    instructions,
    input: prompt,
    max_output_tokens: 900,
    text: {
      format: {
        type: "json_schema",
        name: "verbspark_feedback",
        strict: true,
        schema: FEEDBACK_SCHEMA,
      },
    },
  };

  if (supportsReasoning(OPENAI_MODEL)) {
    requestBody.reasoning = { effort: OPENAI_REASONING_EFFORT };
  }

  const apiResponse = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify(requestBody),
  });

  const raw = await apiResponse.json();

  if (!apiResponse.ok) {
    const message =
      raw?.error?.message ||
      `OpenAI request failed with status ${apiResponse.status}.`;
    const error = new Error(message);
    error.statusCode = apiResponse.status;
    error.expose = true;
    throw error;
  }

  const outputText = extractOutputText(raw);
  const parsed = JSON.parse(outputText);
  return sanitizeFeedback(parsed, payload.mode, locale);
}

function sanitizeFeedback(feedback, mode, locale) {
  const fallback = feedbackFallbackCopy(locale, mode);
  const safeSummary = toSentence(feedback.summary, fallback.summary);
  const safeStrengths = ensureList(feedback.strengths, 2, fallback.strength);
  const safeImprovements = ensureList(feedback.improvements, 2, fallback.improvement);
  const safeRewrite = toSentence(feedback.rewrite, "Your answer can be stronger with one clearer example.");
  const safeNextStep = toSentence(feedback.next_step, fallback.nextStep);
  const safeMemoryUpdate = sanitizeMemoryUpdate(feedback.memory_update, mode, locale);

  return {
    summary: safeSummary,
    scores: {
      clarity: clampNumber(feedback?.scores?.clarity, 35, 98, 72),
      grammar: clampNumber(feedback?.scores?.grammar, 35, 98, 70),
      vocabulary: clampNumber(feedback?.scores?.vocabulary, 35, 98, 71),
    },
    strengths: safeStrengths,
    improvements: safeImprovements,
    rewrite: safeRewrite,
    next_step: safeNextStep,
    memory_update: safeMemoryUpdate,
  };
}

function sanitizeMemoryUpdate(memoryUpdate, mode, locale) {
  const focusTag = MEMORY_WEAKNESS_TAGS.includes(memoryUpdate?.focus_tag)
    ? memoryUpdate.focus_tag
    : mode === "writing"
      ? "structure"
      : "specificity";

  const weaknessTags = normalizeTagList(memoryUpdate?.weakness_tags, MEMORY_WEAKNESS_TAGS, [focusTag]);
  const strengthTags = normalizeTagList(memoryUpdate?.strength_tags, MEMORY_STRENGTH_TAGS, ["clarity"]);

  return {
    focus_tag: focusTag,
    weakness_tags: weaknessTags.length > 0 ? weaknessTags : [focusTag],
    strength_tags: strengthTags.length > 0 ? strengthTags : ["clarity"],
    coach_note: toSentence(memoryUpdate?.coach_note, defaultMemoryCoachNote(locale, focusTag)),
    recommended_drill: toSentence(memoryUpdate?.recommended_drill, defaultMemoryDrill(locale, focusTag, mode)),
  };
}

function normalizeTagList(value, allowedTags, fallback = []) {
  const source = Array.isArray(value) ? value : fallback;
  const unique = [];

  for (const item of source) {
    const tag = String(item || "").trim().toLowerCase();
    if (!allowedTags.includes(tag) || unique.includes(tag)) {
      continue;
    }
    unique.push(tag);
  }

  return unique;
}

function ensureList(value, minLength, fallbackItem) {
  const safeItems = Array.isArray(value)
    ? value.map((item) => String(item || "").trim()).filter(Boolean)
    : [];

  while (safeItems.length < minLength) {
    safeItems.push(fallbackItem);
  }

  return safeItems.slice(0, 4);
}

function toSentence(value, fallback) {
  const text = String(value || "").trim();
  return text || fallback;
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.min(Math.max(Math.round(number), min), max);
}

function extractOutputText(raw) {
  if (typeof raw.output_text === "string" && raw.output_text.trim()) {
    return raw.output_text;
  }

  const parts = [];
  for (const item of raw.output || []) {
    if (item.type !== "message" || !Array.isArray(item.content)) {
      continue;
    }
    for (const content of item.content) {
      if (content.type === "output_text" && typeof content.text === "string") {
        parts.push(content.text);
      }
    }
  }

  if (parts.length > 0) {
    return parts.join("\n");
  }

  throw exposeError("OpenAI returned no text output.", 502);
}

async function sendFile(response, filePath) {
  try {
    const body = await fs.readFile(filePath);
    response.writeHead(200, {
      "Content-Type": contentType(filePath),
      "Cache-Control": "no-cache",
    });
    response.end(body);
  } catch (error) {
    if (error.code === "ENOENT") {
      return sendJson(response, 404, { ok: false, error: "File not found" });
    }
    throw error;
  }
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".html") {
    return "text/html; charset=utf-8";
  }
  if (extension === ".css") {
    return "text/css; charset=utf-8";
  }
  if (extension === ".js") {
    return "application/javascript; charset=utf-8";
  }
  if (extension === ".md") {
    return "text/markdown; charset=utf-8";
  }
  return "application/octet-stream";
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    throw exposeError("Request body is required.", 400);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw exposeError("Request body must be valid JSON.", 400);
  }
}

function validateFeedbackRequest(payload) {
  if (!payload || typeof payload !== "object") {
    throw exposeError("Feedback payload must be an object.", 400);
  }

  const allowedModes = new Set(["speaking", "writing"]);
  if (!allowedModes.has(payload.mode)) {
    throw exposeError('Mode must be "speaking" or "writing".', 400);
  }

  const requiredFields = ["goal", "prompt", "answer"];
  for (const field of requiredFields) {
    if (typeof payload[field] !== "string" || payload[field].trim().length === 0) {
      throw exposeError(`${field} is required.`, 400);
    }
  }

  if (payload.answer.length > 6000) {
    throw exposeError("Answer is too long.", 400);
  }

  if (payload.locale !== undefined && normalizeLocale(payload.locale) === null) {
    throw exposeError('locale must be "en", "ru", or "uz".', 400);
  }

  if (payload.memorySnapshot !== undefined && !isValidMemorySnapshot(payload.memorySnapshot)) {
    throw exposeError("memorySnapshot must be an object with simple memory fields.", 400);
  }
}

function sendJson(response, statusCode, payload, headers = {}) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-cache",
    ...headers,
  });
  response.end(JSON.stringify(payload));
}

function exposeError(message, statusCode) {
  const error = new Error(message);
  error.expose = true;
  error.statusCode = statusCode;
  return error;
}

function supportsReasoning(model) {
  return /^(gpt-5|o[1-9])/i.test(model);
}

function normalizeLocale(value) {
  const locale = String(value || "").toLowerCase().slice(0, 2);
  if (!locale) {
    return "en";
  }
  return ["en", "ru", "uz"].includes(locale) ? locale : null;
}

function localeDisplayName(locale) {
  if (locale === "ru") {
    return "Russian";
  }
  if (locale === "uz") {
    return "Uzbek";
  }
  return "English";
}

function sanitizeMemorySnapshot(snapshot) {
  if (!isValidMemorySnapshot(snapshot)) {
    return {
      reviewedSessions: 0,
      focusTag: "",
      topWeaknesses: [],
      topStrengths: [],
      lastCoachNote: "",
      lastRecommendedDrill: "",
    };
  }

  return {
    reviewedSessions: clampNumber(snapshot.reviewedSessions, 0, 999, 0),
    focusTag: MEMORY_WEAKNESS_TAGS.includes(snapshot.focusTag) ? snapshot.focusTag : "",
    topWeaknesses: normalizeTagList(snapshot.topWeaknesses, MEMORY_WEAKNESS_TAGS).slice(0, 3),
    topStrengths: normalizeTagList(snapshot.topStrengths, MEMORY_STRENGTH_TAGS).slice(0, 3),
    lastCoachNote: String(snapshot.lastCoachNote || "").trim().slice(0, 400),
    lastRecommendedDrill: String(snapshot.lastRecommendedDrill || "").trim().slice(0, 400),
  };
}

function isValidMemorySnapshot(snapshot) {
  return snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot);
}

function defaultMemoryCoachNote(locale, focusTag) {
  const issue = defaultTagLabel(locale, focusTag);
  const copy = {
    en: `Recent pattern: ${issue}. Clean that first before pushing harder vocabulary.`,
    ru: `Последний повторяющийся паттерн: ${issue}. Сначала очисти его, а потом уже усложняй лексику.`,
    uz: `Oxirgi takrorlangan pattern: ${issue}. Avval shuni tozalang, keyin qiyinroq vocabulary'ga o'ting.`,
  };

  return copy[locale] || copy.en;
}

function defaultMemoryDrill(locale, focusTag, mode) {
  const issue = defaultTagLabel(locale, focusTag);
  const copy = {
    en:
      mode === "writing"
        ? `Rewrite one short paragraph and focus only on ${issue}.`
        : `Repeat one short spoken answer and focus only on ${issue}.`,
    ru:
      mode === "writing"
        ? `Перепиши один короткий абзац и сфокусируйся только на теме ${issue}.`
        : `Повтори один короткий устный ответ и сфокусируйся только на теме ${issue}.`,
    uz:
      mode === "writing"
        ? `Bitta qisqa paragrafni qayta yozing va faqat ${issue} ga e'tibor bering.`
        : `Bitta qisqa spoken javobni yana takrorlang va faqat ${issue} ga e'tibor bering.`,
  };

  return copy[locale] || copy.en;
}

function defaultTagLabel(locale, tag) {
  const labels = {
    en: {
      connector: "connectors",
      punctuation: "punctuation",
      past_tense: "past tense",
      follow_up: "follow-up questions",
      specificity: "specific detail",
      length: "longer answers",
      keyword: "prompt keywords",
      structure: "clear structure",
      capitalization: 'capital "I"',
      agreement: "grammar agreement",
      detail: "real detail",
      vocabulary: "track vocabulary",
      clarity: "clear phrasing",
      confidence: "confident delivery",
    },
    ru: {
      connector: "связки",
      punctuation: "пунктуация",
      past_tense: "прошедшее время",
      follow_up: "уточняющие вопросы",
      specificity: "конкретные детали",
      length: "более длинные ответы",
      keyword: "слова из задания",
      structure: "четкая структура",
      capitalization: 'заглавная "I"',
      agreement: "грамматическое согласование",
      detail: "реальные детали",
      vocabulary: "слова по треку",
      clarity: "ясная формулировка",
      confidence: "уверенная подача",
    },
    uz: {
      connector: "connectorlar",
      punctuation: "tinish belgilari",
      past_tense: "past tense",
      follow_up: "follow-up savollar",
      specificity: "aniq detail",
      length: "uzunroq javoblar",
      keyword: "topshiriq kalit so'zlari",
      structure: "aniq struktura",
      capitalization: 'katta "I"',
      agreement: "grammatik moslashuv",
      detail: "real detail",
      vocabulary: "yo'nalish so'zlari",
      clarity: "aniq ifoda",
      confidence: "ishonchli aytish",
    },
  };

  return labels[locale]?.[tag] || labels.en[tag] || tag;
}

function feedbackFallbackCopy(locale, mode) {
  const localized = {
    en: {
      summary: "Clear base. Push the answer with one more precise detail.",
      strength: "Your core idea is understandable.",
      improvement: "Add one clearer example or stronger connector.",
      nextStep:
        mode === "speaking"
          ? "Answer the same prompt again in 30 to 45 seconds with one concrete result."
          : "Rewrite the paragraph with one stronger opening and one more precise detail.",
    },
    ru: {
      summary: "База уже понятна. Чтобы ответ стал сильнее, добавь одну более точную деталь.",
      strength: "Основная мысль уже понятна.",
      improvement: "Добавь один более ясный пример или более сильную связку.",
      nextStep:
        mode === "speaking"
          ? "Ответь на тот же вопрос еще раз за 30-45 секунд и добавь один конкретный результат."
          : "Перепиши абзац с более сильным началом и одной более точной деталью.",
    },
    uz: {
      summary: "Asos tushunarli. Javobni kuchaytirish uchun bitta aniqroq detail qo'shing.",
      strength: "Asosiy fikr allaqachon tushunarli.",
      improvement: "Bitta aniqroq misol yoki kuchliroq connector qo'shing.",
      nextStep:
        mode === "speaking"
          ? "Shu savolga yana 30-45 soniyada javob bering va bitta aniq natija qo'shing."
          : "Paragrafni kuchliroq opening va bitta aniqroq detail bilan qayta yozing.",
    },
  };

  return localized[locale] || localized.en;
}

function loadEnvFile(filePath) {
  try {
    const content = require("node:fs").readFileSync(filePath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }

      const separatorIndex = trimmed.indexOf("=");
      if (separatorIndex === -1) {
        continue;
      }

      const key = trimmed.slice(0, separatorIndex).trim();
      const rawValue = trimmed.slice(separatorIndex + 1).trim();
      const value = rawValue.replace(/^['"]|['"]$/g, "");
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, () => {
    console.log(`VerbSpark AI server is running on http://localhost:${PORT}`);
    if (!OPENAI_API_KEY) {
      console.log("OPENAI_API_KEY is missing. Live feedback will stay in local fallback mode.");
    } else {
      console.log(`Live OpenAI feedback is enabled with model ${OPENAI_MODEL}.`);
    }
  });
}

module.exports = {
  createServer,
};
