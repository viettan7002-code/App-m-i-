import { GoogleGenAI, Modality, Type } from "@google/genai";
import type { LiveServerMessage } from "@google/genai";

export interface AvailableVoiceOption {
  id: string;
  apiId: string;
  name: string;
  description: string;
  type: "female" | "male" | "child";
  pitchAdjust?: number;
}

export interface TTSRequest {
  text: string;
  voiceId: string;
  speed: number;
  pitch: number;
  isSSML: boolean;
  customStyle?: string;
  useVoiceDesign?: boolean;
  voiceName?: string;
  voiceDescription?: string;
  voiceType?: string;
  voiceRegion?: string;
  language?: string;
  autoEmotion?: boolean;
  autoDialogue?: boolean;
  rawSpeed?: number;
  rawPitch?: number;
  availableVoices?: AvailableVoiceOption[];
}

export interface TranscribeRequest {
  audioBase64: string;
  mimeType: string;
  language: string;
}

export interface CloneVoiceRequest {
  audioBase64: string;
  mimeType: string;
  profileName?: string;
}

export interface CloneVoiceResponse {
  baseVoice: string;
  region?: string;
  stylePrompt: string;
  summaryVi: string;
  pitchOffset: number;
  speakingRate: number;
  sampleTranscript: string;
}

export type KeyCooldownReason = "rpm" | "daily" | "invalid";
export type ApiKeyStatus = "active" | "ready" | "exhausted";

export interface StoredApiKeyRecord {
  id: string;
  apiKey: string;
  addedAt: number;
}

export interface ApiKeyViewItem {
  id: string;
  apiKey: string;
  maskedKey: string;
  status: ApiKeyStatus;
  cooldownReason?: KeyCooldownReason;
  addedAt: number;
}

export interface DirectLiveCallbacks {
  onReady: () => void;
  onAudio: (base64Pcm24k: string) => void;
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onInterrupted: () => void;
  onTurnComplete: () => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export interface DirectLiveSessionHandle {
  sendAudio: (base64Pcm16k: string) => void;
  close: () => void;
}

// ============================================================================
// Client-side Multi-Key Storage, Status Tracking & Rotation (localStorage)
// ============================================================================

const API_KEYS_STORAGE_KEY = "giongnoiviet_gemini_api_keys_v1";
const ACTIVE_KEY_ID_STORAGE_KEY = "giongnoiviet_active_gemini_key_id_v1";
const KEY_COOLDOWNS_STORAGE_KEY = "giongnoiviet_gemini_key_cooldowns_v1";

const KEY_COOLDOWN_MS: Record<KeyCooldownReason, number> = {
  rpm: 60 * 1000,
  daily: 15 * 60 * 1000,
  invalid: 24 * 60 * 60 * 1000,
};

interface KeyCooldownEntry {
  until: number;
  reason: KeyCooldownReason;
}

interface GeminiClientBundle {
  ai: GoogleGenAI;
  ttsAi: GoogleGenAI;
  liveAi: GoogleGenAI;
}

const geminiClientCache = new Map<string, GeminiClientBundle>();
const apiKeyListeners = new Set<() => void>();

function notifyApiKeyListeners(): void {
  for (const listener of apiKeyListeners) {
    try {
      listener();
    } catch {
      // Ignore UI subscriber errors
    }
  }
}

export function subscribeApiKeys(listener: () => void): () => void {
  apiKeyListeners.add(listener);
  return () => {
    apiKeyListeners.delete(listener);
  };
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 10) {
    return `${trimmed.slice(0, 3)}...${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

function sanitizeApiKeyCandidate(rawValue: string): string | null {
  let cleaned = rawValue.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned || cleaned.length < 16 || /\s/.test(cleaned)) {
    return null;
  }
  if (
    /^(your[_-]?|replace[_-]?|placeholder|example|dummy|sample|test[_-]?key|none|null|undefined|insert[_-]?|gemini_api_key|<.*>|\.{3,}|x{4,})/i.test(
      cleaned
    )
  ) {
    return null;
  }
  return cleaned;
}

function loadStoredKeyRecords(): StoredApiKeyRecord[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(API_KEYS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const valid: StoredApiKeyRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const rawKey = typeof obj.apiKey === "string" ? sanitizeApiKeyCandidate(obj.apiKey) : null;
      if (!rawKey || seen.has(rawKey)) continue;
      seen.add(rawKey);
      valid.push({
        id:
          typeof obj.id === "string" && obj.id.trim()
            ? obj.id.trim()
            : `key-${valid.length + 1}`,
        apiKey: rawKey,
        addedAt: typeof obj.addedAt === "number" ? obj.addedAt : Date.now(),
      });
    }
    return valid;
  } catch {
    return [];
  }
}

function saveStoredKeyRecords(records: StoredApiKeyRecord[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(API_KEYS_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage quota errors
  }
}

function loadActiveKeyId(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(ACTIVE_KEY_ID_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function saveActiveKeyId(id: string): void {
  if (typeof window === "undefined") return;
  try {
    if (id) {
      window.localStorage.setItem(ACTIVE_KEY_ID_STORAGE_KEY, id);
    } else {
      window.localStorage.removeItem(ACTIVE_KEY_ID_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

function loadCooldownMap(): Record<string, KeyCooldownEntry> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(KEY_COOLDOWNS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const now = Date.now();
    const cleaned: Record<string, KeyCooldownEntry> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v !== "object") continue;
      const entry = v as Partial<KeyCooldownEntry>;
      if (
        typeof entry.until === "number" &&
        entry.until > now &&
        (entry.reason === "rpm" || entry.reason === "daily" || entry.reason === "invalid")
      ) {
        cleaned[k] = { until: entry.until, reason: entry.reason };
      }
    }
    return cleaned;
  } catch {
    return {};
  }
}

function saveCooldownMap(map: Record<string, KeyCooldownEntry>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(KEY_COOLDOWNS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

function getCooldownScopeKey(apiKey: string, scope = "global"): string {
  return `${apiKey}::${scope}`;
}

function getKeyCooldown(apiKey: string, scope = "global"): KeyCooldownEntry | undefined {
  const map = loadCooldownMap();
  const now = Date.now();
  let mutated = false;

  const invalidKey = getCooldownScopeKey(apiKey, "invalid");
  const invalidEntry = map[invalidKey];
  if (invalidEntry) {
    if (invalidEntry.until > now) return invalidEntry;
    delete map[invalidKey];
    mutated = true;
  }

  const scopedKey = getCooldownScopeKey(apiKey, scope);
  const scopedEntry = map[scopedKey];
  if (scopedEntry) {
    if (scopedEntry.until > now) return scopedEntry;
    delete map[scopedKey];
    mutated = true;
  }

  if (scope === "global") {
    const prefix = `${apiKey}::`;
    for (const [k, entry] of Object.entries(map)) {
      if (k.startsWith(prefix) && entry.until > now) {
        return entry;
      }
    }
  }

  if (mutated) {
    saveCooldownMap(map);
  }
  return undefined;
}

function clearCooldownForKey(apiKey: string): void {
  const map = loadCooldownMap();
  const prefix = `${apiKey}::`;
  let mutated = false;
  for (const k of Object.keys(map)) {
    if (k.startsWith(prefix)) {
      delete map[k];
      mutated = true;
    }
  }
  if (mutated) {
    saveCooldownMap(map);
  }
}

function resolveActiveKeyIndex(records: StoredApiKeyRecord[]): number {
  if (records.length === 0) return -1;
  const activeId = loadActiveKeyId();
  const idx = records.findIndex((r) => r.id === activeId);
  return idx >= 0 ? idx : 0;
}

export function hasConfiguredApiKeys(): boolean {
  return loadStoredKeyRecords().length > 0;
}

export function getApiKeysSnapshot(): ApiKeyViewItem[] {
  const records = loadStoredKeyRecords();
  const activeIdx = resolveActiveKeyIndex(records);

  return records.map((rec, index) => {
    const cooldown = getKeyCooldown(rec.apiKey, "global");
    let status: ApiKeyStatus = index === activeIdx ? "active" : "ready";
    if (cooldown) {
      status = "exhausted";
    }
    return {
      id: rec.id,
      apiKey: rec.apiKey,
      maskedKey: maskApiKey(rec.apiKey),
      status,
      ...(cooldown ? { cooldownReason: cooldown.reason } : {}),
      addedAt: rec.addedAt,
    };
  });
}

export function saveApiKeysFromText(rawText: string): {
  added: number;
  refreshed: number;
  total: number;
  invalidCount: number;
} {
  const tokens = rawText
    .split(/[\r\n,;]+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const existing = loadStoredKeyRecords();
  const byKey = new Map<string, StoredApiKeyRecord>();
  for (const rec of existing) {
    byKey.set(rec.apiKey, rec);
  }

  let added = 0;
  let refreshed = 0;
  let invalidCount = 0;
  let firstNewId = "";

  for (const token of tokens) {
    const candidate = sanitizeApiKeyCandidate(token);
    if (!candidate) {
      invalidCount++;
      continue;
    }
    const existingRec = byKey.get(candidate);
    if (existingRec) {
      clearCooldownForKey(candidate);
      refreshed++;
      continue;
    }
    const id = `key-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const record: StoredApiKeyRecord = {
      id,
      apiKey: candidate,
      addedAt: Date.now(),
    };
    existing.push(record);
    byKey.set(candidate, record);
    clearCooldownForKey(candidate);
    if (!firstNewId) firstNewId = id;
    added++;
  }

  saveStoredKeyRecords(existing);

  const currentActiveId = loadActiveKeyId();
  const activeStillExists = existing.some((r) => r.id === currentActiveId);
  if ((!activeStillExists || !currentActiveId) && existing.length > 0) {
    saveActiveKeyId(firstNewId || existing[0].id);
  }

  notifyApiKeyListeners();
  return {
    added,
    refreshed,
    total: existing.length,
    invalidCount,
  };
}

export function selectActiveApiKey(id: string): void {
  const records = loadStoredKeyRecords();
  const target = records.find((r) => r.id === id);
  if (!target) return;
  clearCooldownForKey(target.apiKey);
  saveActiveKeyId(target.id);
  notifyApiKeyListeners();
}

export function deleteApiKeyById(id: string): void {
  const records = loadStoredKeyRecords();
  const target = records.find((r) => r.id === id);
  const remaining = records.filter((r) => r.id !== id);
  if (target) {
    clearCooldownForKey(target.apiKey);
  }
  saveStoredKeyRecords(remaining);
  const currentActiveId = loadActiveKeyId();
  if (currentActiveId === id || !remaining.some((r) => r.id === currentActiveId)) {
    saveActiveKeyId(remaining[0]?.id ?? "");
  }
  notifyApiKeyListeners();
}

export function clearAllApiKeys(): void {
  saveStoredKeyRecords([]);
  saveActiveKeyId("");
  saveCooldownMap({});
  notifyApiKeyListeners();
}

function getGeminiClientBundle(apiKey: string): GeminiClientBundle {
  const existing = geminiClientCache.get(apiKey);
  if (existing) return existing;

  // Note: Never pass forbidden browser headers like "User-Agent" in client-side fetch!
  const bundle: GeminiClientBundle = {
    ai: new GoogleGenAI({ apiKey }),
    ttsAi: new GoogleGenAI({ apiKey, apiVersion: "v1beta" }),
    liveAi: new GoogleGenAI({ apiKey, apiVersion: "v1beta" }),
  };

  if (geminiClientCache.size >= 30) {
    const oldestKey = geminiClientCache.keys().next().value;
    if (oldestKey) geminiClientCache.delete(oldestKey);
  }
  geminiClientCache.set(apiKey, bundle);
  return bundle;
}

function isDailyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /PerDay|GenerateRequestsPerDay|retry in \d+h|per_day|limit:\s*10\b/i.test(msg);
}

function extractGeminiErrorDetails(err: unknown): { status?: number; message: string } {
  const errObj = err as
    | { status?: number; code?: number; message?: string; reason?: string }
    | undefined;
  let status =
    typeof errObj?.status === "number"
      ? errObj.status
      : typeof errObj?.code === "number"
        ? errObj.code
        : undefined;
  let message =
    typeof errObj?.message === "string"
      ? errObj.message
      : typeof errObj?.reason === "string"
        ? errObj.reason
        : String(err ?? "");

  const trimmed = message.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { code?: number; message?: string; status?: string };
      };
      if (typeof parsed?.error?.code === "number" && !status) {
        status = parsed.error.code;
      }
      if (typeof parsed?.error?.message === "string") {
        message = `${parsed.error.status ?? ""} ${parsed.error.message}`.trim();
      }
    } catch {
      // Ignore non-JSON error message
    }
  }

  return { status, message };
}

function classifyRotatableGeminiError(err: unknown): KeyCooldownReason | null {
  const { status, message } = extractGeminiErrorDetails(err);

  if (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED|invalid api key|unauthenticated/i.test(
      message
    )
  ) {
    return "invalid";
  }

  if (
    status === 429 ||
    /RESOURCE_EXHAUSTED|quota exceeded|exceeded your current quota|rate[- ]?limit|too many requests|quota/i.test(
      message
    )
  ) {
    return isDailyQuotaError(err) ? "daily" : "rpm";
  }

  return null;
}

function markGeminiKeyUnavailable(
  records: StoredApiKeyRecord[],
  failedIndex: number,
  reason: KeyCooldownReason,
  scope = "global"
): void {
  const entry = records[failedIndex];
  if (!entry) return;

  const map = loadCooldownMap();
  const targetKey =
    reason === "invalid"
      ? getCooldownScopeKey(entry.apiKey, "invalid")
      : getCooldownScopeKey(entry.apiKey, scope);

  map[targetKey] = {
    until: Date.now() + KEY_COOLDOWN_MS[reason],
    reason,
  };
  saveCooldownMap(map);

  if (records.length > 1 && loadActiveKeyId() === entry.id) {
    const nextRecord = records[(failedIndex + 1) % records.length];
    if (nextRecord) {
      saveActiveKeyId(nextRecord.id);
    }
  }
  notifyApiKeyListeners();
}

function markGeminiKeyHealthy(
  records: StoredApiKeyRecord[],
  index: number,
  scope = "global"
): void {
  const entry = records[index];
  if (!entry) return;

  const map = loadCooldownMap();
  const invalidKey = getCooldownScopeKey(entry.apiKey, "invalid");
  const scopedKey = getCooldownScopeKey(entry.apiKey, scope);
  let mutated = false;
  if (map[invalidKey]) {
    delete map[invalidKey];
    mutated = true;
  }
  if (map[scopedKey]) {
    delete map[scopedKey];
    mutated = true;
  }
  if (mutated) {
    saveCooldownMap(map);
  }
  if (loadActiveKeyId() !== entry.id) {
    saveActiveKeyId(entry.id);
  }
  notifyApiKeyListeners();
}

function getCandidateKeyOrder(
  records: StoredApiKeyRecord[],
  options?: { allowCooledFallback?: boolean; scope?: string }
): number[] {
  if (records.length === 0) return [];
  const scope = options?.scope ?? "global";
  const activeIdx = resolveActiveKeyIndex(records);
  const startIdx = activeIdx >= 0 ? activeIdx : 0;

  const circular: number[] = [];
  for (let offset = 0; offset < records.length; offset++) {
    circular.push((startIdx + offset) % records.length);
  }

  const fresh: number[] = [];
  const rpmCooled: number[] = [];
  const otherCooled: number[] = [];

  for (const idx of circular) {
    const cooldown = getKeyCooldown(records[idx].apiKey, scope);
    if (!cooldown) {
      fresh.push(idx);
    } else if (cooldown.reason === "rpm") {
      rpmCooled.push(idx);
    } else {
      otherCooled.push(idx);
    }
  }

  if (fresh.length > 0) {
    return options?.allowCooledFallback ? [...fresh, ...rpmCooled] : fresh;
  }

  return [
    ...rpmCooled,
    ...otherCooled.sort((a, b) => {
      const ca = getKeyCooldown(records[a].apiKey, scope)?.until ?? 0;
      const cb = getKeyCooldown(records[b].apiKey, scope)?.until ?? 0;
      return ca - cb;
    }),
  ];
}

function formatClientGeminiError(err: unknown, fallbackMessage: string): string {
  const { status, message } = extractGeminiErrorDetails(err);
  const keyCount = loadStoredKeyRecords().length;

  if (keyCount === 0) {
    return "Chưa có Gemini API Key nào được lưu. Vui lòng mở Menu (☰) > Quản lý API Key để dán 1 hoặc nhiều key.";
  }

  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(message)) {
    if (isDailyQuotaError(err)) {
      return keyCount > 1
        ? `Tất cả ${keyCount} API Key đã lưu đều đã dùng hết lượt trong ngày (giới hạn gói miễn phí của Google Gemini). Vui lòng thêm API Key mới trong Menu > Quản lý API Key hoặc đợi hệ thống làm mới hạn mức.`
        : "API Key hiện tại đã dùng hết lượt tạo giọng nói miễn phí trong ngày. Vui lòng thêm API Key khác trong Menu > Quản lý API Key hoặc đợi hạn mức làm mới.";
    }
    return keyCount > 1
      ? `Tất cả ${keyCount} API Key hiện tạm thời vượt quá giới hạn lượt gọi mỗi phút. Vui lòng đợi khoảng 30–60 giây rồi thử lại.`
      : "API Key hiện tạm thời vượt quá giới hạn lượt gọi mỗi phút. Vui lòng đợi khoảng 30–60 giây rồi thử lại.";
  }

  if (
    status === 401 ||
    status === 403 ||
    /PERMISSION_DENIED|API_KEY_INVALID|API key not valid/i.test(message)
  ) {
    return keyCount > 1
      ? `Tất cả ${keyCount} API Key đã lưu đều không hợp lệ hoặc chưa có quyền truy cập model này. Vui lòng kiểm tra lại trong Menu > Quản lý API Key.`
      : "API Key không hợp lệ hoặc chưa có quyền truy cập model này. Vui lòng kiểm tra lại trong Menu > Quản lý API Key.";
  }

  return message || fallbackMessage;
}

async function executeWithGeminiKeyFallback<T>(
  operationName: string,
  task: (clients: GeminiClientBundle, record: StoredApiKeyRecord, keyIndex: number) => Promise<T>,
  scope = operationName
): Promise<T> {
  const records = loadStoredKeyRecords();
  if (records.length === 0) {
    throw new Error(
      "Chưa có Gemini API Key nào được lưu. Vui lòng mở Menu (☰) > Quản lý API Key để dán 1 hoặc nhiều key."
    );
  }

  const candidates = getCandidateKeyOrder(records, { allowCooledFallback: true, scope });
  let lastError: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const keyIndex = candidates[i];
    const record = records[keyIndex];

    const liveCooldown = getKeyCooldown(record.apiKey, scope);
    const hasRemainingUncooled = candidates
      .slice(i + 1)
      .some((remIdx) => !getKeyCooldown(records[remIdx].apiKey, scope));
    if (liveCooldown && hasRemainingUncooled) {
      continue;
    }

    const clients = getGeminiClientBundle(record.apiKey);

    try {
      const result = await task(clients, record, keyIndex);
      markGeminiKeyHealthy(records, keyIndex, scope);
      return result;
    } catch (err: unknown) {
      lastError = err;
      const rotatableReason = classifyRotatableGeminiError(err);
      if (rotatableReason) {
        markGeminiKeyUnavailable(records, keyIndex, rotatableReason, scope);
        const nextIdx = i < candidates.length - 1 ? candidates[i + 1] : undefined;
        console.warn(
          `[GeminiKeyFallback:${operationName}] Key ${maskApiKey(record.apiKey)} failed (${rotatableReason})${
            nextIdx !== undefined
              ? `, switching to ${maskApiKey(records[nextIdx].apiKey)}`
              : ", all candidate keys exhausted"
          }.`
        );
        continue;
      }
      throw err;
    }
  }

  throw lastError ?? new Error("Không thể kết nối tới Gemini API.");
}

// ============================================================================
// Voice Catalog, Strict Gender Locking & Emotion/Dialogue Casting
// ============================================================================

const MALE_GEMINI_VOICES = new Set([
  "Puck",
  "Charon",
  "Fenrir",
  "Orus",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Algenib",
  "Rasalgethi",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
]);

const FEMALE_GEMINI_VOICES = new Set([
  "Aoede",
  "Kore",
  "Leda",
  "Zephyr",
  "Autonoe",
  "Callirrhoe",
  "Despina",
  "Erinome",
  "Laomedeia",
  "Achernar",
]);

const ALLOWED_VOICES = new Set([
  ...MALE_GEMINI_VOICES,
  ...FEMALE_GEMINI_VOICES,
]);

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/mpeg",
  "audio/aac",
  "audio/flac",
  "audio/3gpp",
]);

function normalizeAudioMimeType(raw?: unknown): string {
  const base =
    typeof raw === "string"
      ? raw.split(";")[0].trim().toLowerCase()
      : "audio/webm";
  const aliasMap: Record<string, string> = {
    "audio/mp3": "audio/mpeg",
    "audio/x-mpeg": "audio/mpeg",
    "audio/x-m4a": "audio/mp4",
    "audio/m4a": "audio/mp4",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/x-aac": "audio/aac",
    "application/ogg": "audio/ogg",
    "audio/x-flac": "audio/flac",
  };
  const mapped = aliasMap[base] || base;
  return ALLOWED_AUDIO_MIME_TYPES.has(mapped) ? mapped : "audio/webm";
}

const MAX_TEXT_LENGTH = 50000;
const MAX_AUDIO_BASE64_LENGTH = 15_000_000;

function buildSpeechStyle(speed: number, pitch: number): string | undefined {
  const cues: string[] = [];

  if (pitch >= 7) {
    cues.push("high-pitched, youthful childlike voice");
  } else if (pitch >= 3) {
    cues.push("bright, elevated pitch");
  } else if (pitch > 0) {
    cues.push("slightly higher pitch");
  } else if (pitch <= -7) {
    cues.push("very deep, resonant bass pitch");
  } else if (pitch <= -3) {
    cues.push("deep, lower pitch");
  } else if (pitch < 0) {
    cues.push("slightly lower pitch");
  }

  if (speed >= 1.5) {
    cues.push("fast speaking pace");
  } else if (speed > 1.1) {
    cues.push("brisk, energetic pace");
  } else if (speed <= 0.65) {
    cues.push("very slow, deliberate pace");
  } else if (speed < 0.9) {
    cues.push("calm, unhurried pace");
  }

  return cues.length > 0 ? cues.join(", ") : undefined;
}

type SpeakerRole = "NARRATOR" | "MALE" | "FEMALE";
type CharacterGender = "male" | "female" | "neutral";
type CharacterAgeGroup = "child" | "young_adult" | "adult" | "senior";

interface CharacterVoiceProfile {
  characterId: string;
  displayName: string;
  gender: CharacterGender;
  ageGroup: CharacterAgeGroup;
  appVoiceId: string;
  appVoiceName: string;
  appVoiceDescription: string;
  voiceName: string;
  ageStylePrompt: string;
  personaPromptEn: string;
  pitchBiasBase: number;
}

interface EmotionSegment {
  characterId: string;
  speakerRole: SpeakerRole;
  text: string;
  emotion: string;
  stylePrompt: string;
  pauseAfterMs: number;
  pitchBias: number;
  speedFactor: number;
}

interface EmotionAnalysisResult {
  hasDialogue: boolean;
  voiceLockSummary: string;
  characters: CharacterVoiceProfile[];
  segments: EmotionSegment[];
}

interface VoiceLockAnchor {
  regionLabelVi: string;
  regionPromptEn: string;
  personaPromptEn: string;
}

const DEFAULT_VI_VOICES: AvailableVoiceOption[] = [
  { id: "vi-f1", apiId: "Kore", name: "Mai Linh (Hà Nội)", description: "Giọng nữ chuẩn miền Bắc, truyền cảm.", type: "female" },
  { id: "vi-f2", apiId: "Zephyr", name: "Ngọc Lan (Sài Gòn)", description: "Giọng nữ Review Phim chuyên nghiệp.", type: "female" },
  { id: "vi-f3", apiId: "Kore", name: "Thanh Trúc (Đà Nẵng)", description: "Giọng nữ miền Trung nhẹ nhàng.", type: "female" },
  { id: "vi-f4", apiId: "Zephyr", name: "Tú Anh (Thuyết Minh)", description: "Giọng nữ ấm áp cho phim bộ.", type: "female" },
  { id: "vi-f5", apiId: "Kore", name: "Bích Phương (Podcast)", description: "Giọng nữ tâm tình, sâu lắng.", type: "female" },
  { id: "vi-f6", apiId: "Zephyr", name: "Minh Thư (Bản Tin)", description: "Giọng nữ thời sự chính luận.", type: "female" },
  { id: "vi-f7", apiId: "Kore", name: "Hồng Ngọc (Quảng Cáo)", description: "Giọng nữ năng động, lôi cuốn.", type: "female" },
  { id: "vi-f8", apiId: "Zephyr", name: "Khánh Ly (Kể Chuyện)", description: "Giọng đọc truyện đêm khuya.", type: "female" },
  { id: "vi-f9", apiId: "Kore", name: "Thanh Vân (Giảng Dạy)", description: "Giọng nữ sư phạm, rõ chữ.", type: "female" },
  { id: "vi-f10", apiId: "Zephyr", name: "Kim Ngân (Hội Thoại)", description: "Giọng nữ tự nhiên đời thường.", type: "female" },
  { id: "vi-f11", apiId: "Kore", name: "Thu Hà (Bắc Ninh)", description: "Giọng nữ quan họ nhẹ nhàng.", type: "female" },
  { id: "vi-f12", apiId: "Zephyr", name: "Diệu Nhi (Hài Hước)", description: "Giọng nữ vui vẻ, tốc độ nhanh.", type: "female" },
  { id: "vi-f13", apiId: "Kore", name: "Thùy Chi (Trong Trẻo)", description: "Giọng nữ cao, thanh thoát.", type: "female" },
  { id: "vi-f14", apiId: "Zephyr", name: "Lan Hương (Báo Chí)", description: "Giọng nữ đọc báo, tốc độ vừa.", type: "female" },
  { id: "vi-f15", apiId: "Kore", name: "Phương Thảo (Y tế)", description: "Giọng nữ điềm tĩnh, an tâm.", type: "female" },
  { id: "vi-m1", apiId: "Charon", name: "Hùng Cường (Lực Lưỡng)", description: "Giọng nam mạnh mẽ, uy lực, trầm dày.", type: "male" },
  { id: "vi-m2", apiId: "Puck", name: "Minh Quang (Review)", description: "Giọng nam Review Phim triệu view.", type: "male" },
  { id: "vi-m3", apiId: "Fenrir", name: "Hoàng Dũng (Trầm Ấm)", description: "Giọng nam kể chuyện, tâm sự.", type: "male" },
  { id: "vi-m4", apiId: "Puck", name: "Quốc Anh (Thuyết Minh)", description: "Giọng nam kể chuyện phim hành động.", type: "male" },
  { id: "vi-m5", apiId: "Charon", name: "Đức Thành (Thời Sự)", description: "Giọng nam biên tập viên đài truyền hình.", type: "male" },
  { id: "vi-m6", apiId: "Fenrir", name: "Văn Nam (Hào Sảng)", description: "Giọng nam quảng cáo, năng lượng.", type: "male" },
  { id: "vi-m7", apiId: "Puck", name: "Thanh Sơn (Giảng Viên)", description: "Giọng nam đĩnh đạc, dễ hiểu.", type: "male" },
  { id: "vi-m8", apiId: "Charon", name: "Hữu Phước (Thể Thao)", description: "Giọng bình luận viên bóng đá.", type: "male" },
  { id: "vi-m9", apiId: "Fenrir", name: "Mạnh Tùng (Podcast)", description: "Giọng nam sâu sắc cho podcast.", type: "male" },
  { id: "vi-m10", apiId: "Puck", name: "Gia Huy (Thanh Niên)", description: "Giọng nam trẻ trung, hiện đại.", type: "male" },
  { id: "vi-m11", apiId: "Charon", name: "Trọng Hiếu (Kinh Doanh)", description: "Giọng nam chuyên nghiệp, uy tín.", type: "male" },
  { id: "vi-m12", apiId: "Fenrir", name: "Quang Thắng (Hài Hước)", description: "Giọng nam dí dỏm, nhấn nhá.", type: "male" },
  { id: "vi-m13", apiId: "Puck", name: "Duy Mạnh (Mạnh Mẽ)", description: "Giọng nam cá tính, quyết liệt.", type: "male" },
  { id: "vi-m14", apiId: "Charon", name: "Tiến Dũng (Khoa Học)", description: "Giọng nam đọc tài liệu, chậm rãi.", type: "male" },
  { id: "vi-m15", apiId: "Fenrir", name: "Bảo Long (Du Lịch)", description: "Giọng nam cảm hứng, tự do.", type: "male" },
  { id: "vi-c1", apiId: "Zephyr", name: "Bé Bún (Gái Bắc)", description: "Giọng bé gái miền Bắc hồn nhiên.", type: "child", pitchAdjust: 8 },
  { id: "vi-c2", apiId: "Puck", name: "Bé Bo (Trai Bắc)", description: "Giọng bé trai miền Bắc lém lỉnh.", type: "child", pitchAdjust: 7 },
  { id: "vi-c3", apiId: "Kore", name: "Bé Na (Gái Nam)", description: "Giọng bé gái miền Nam ngọt ngào.", type: "child", pitchAdjust: 8 },
  { id: "vi-c4", apiId: "Puck", name: "Bé Tèo (Trai Nam)", description: "Giọng bé trai miền Nam ngây ngô.", type: "child", pitchAdjust: 7 },
  { id: "vi-c5", apiId: "Zephyr", name: "Bé Mầm (Gái Trung)", description: "Giọng bé gái miền Trung đáng yêu.", type: "child", pitchAdjust: 9 },
  { id: "vi-c6", apiId: "Puck", name: "Bé Sóc (Trai Trung)", description: "Giọng bé trai miền Trung hoạt bát.", type: "child", pitchAdjust: 8 },
  { id: "vi-c7", apiId: "Kore", name: "Bé Dâu (Gái Nhỏ)", description: "Giọng bé gái 4-5 tuổi.", type: "child", pitchAdjust: 10 },
  { id: "vi-c8", apiId: "Puck", name: "Bé Gấu (Trai Nhỏ)", description: "Giọng bé trai 4-5 tuổi.", type: "child", pitchAdjust: 9 },
  { id: "vi-c9", apiId: "Zephyr", name: "Bé Su (Hoạt Hình)", description: "Giọng nhân vật hoạt hình nhí.", type: "child", pitchAdjust: 11 },
  { id: "vi-c10", apiId: "Puck", name: "Bé Bi (Kể Chuyện)", description: "Giọng bé kể chuyện cổ tích.", type: "child", pitchAdjust: 7.5 },
];

function getDefaultVoicesForLanguage(language: string): AvailableVoiceOption[] {
  if (language === "vi") return DEFAULT_VI_VOICES;
  const prefix = `(${language.toUpperCase()}) `;
  return [
    { id: `${language}-f1`, apiId: "Kore", name: `${prefix}Female 1`, description: "Professional female voice.", type: "female" },
    { id: `${language}-f2`, apiId: "Zephyr", name: `${prefix}Female 2`, description: "Friendly female voice.", type: "female" },
    { id: `${language}-m1`, apiId: "Charon", name: `${prefix}Male 1`, description: "Deep male voice.", type: "male" },
    { id: `${language}-m2`, apiId: "Puck", name: `${prefix}Male 2`, description: "Energetic male voice.", type: "male" },
    { id: `${language}-c1`, apiId: "Zephyr", name: `${prefix}Child 1`, description: "Child voice.", type: "child", pitchAdjust: 8 },
  ];
}

function normalizeAvailableVoices(
  rawVoices: AvailableVoiceOption[] | undefined,
  language: string
): AvailableVoiceOption[] {
  const normalized: AvailableVoiceOption[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(rawVoices)) {
    for (const item of rawVoices) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id.trim().slice(0, 40) : "";
      const apiId = typeof item.apiId === "string" ? item.apiId.trim() : "";
      const name = typeof item.name === "string" ? item.name.trim().slice(0, 80) : "";
      const description =
        typeof item.description === "string" ? item.description.trim().slice(0, 160) : "";
      const rawType = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";

      if (
        !id ||
        seenIds.has(id) ||
        !ALLOWED_VOICES.has(apiId) ||
        (rawType !== "female" && rawType !== "male" && rawType !== "child")
      ) {
        continue;
      }

      const pitchAdjust =
        typeof item.pitchAdjust === "number" && Number.isFinite(item.pitchAdjust)
          ? Math.min(20, Math.max(-20, item.pitchAdjust))
          : undefined;

      seenIds.add(id);
      normalized.push({
        id,
        apiId,
        name: name || id,
        description,
        type: rawType,
        ...(pitchAdjust !== undefined ? { pitchAdjust } : {}),
      });
    }
  }

  return normalized.length > 0 ? normalized : getDefaultVoicesForLanguage(language);
}

function formatCatalogForPrompt(catalogVoices: AvailableVoiceOption[]): string {
  return catalogVoices
    .map(
      (v) =>
        `  * id="${v.id}" | voiceName="${v.apiId}" | type=${v.type} | "${v.name}" — ${v.description}`
    )
    .join("\n");
}

const SOUTHERN_VI_DIRECTIVE =
  "Sử dụng chuẩn ngữ âm tiếng Việt miền Nam (Sài Gòn), phát âm mềm mại, giữ nguyên âm sắc, cao độ và ngữ điệu đặc trưng của người miền Nam từ file giọng mẫu, tuyệt đối không chuyển sang giọng miền Bắc";

const SOUTHERN_EN_DIRECTIVE =
  "MANDATORY Southern Vietnamese (Saigon / miền Nam) accent on every single syllable: soft melodic Southern dipping-rising hoi/nga tones, relaxed Southern consonants (v/d/gi/r), warm open Southern vowels; NEVER switch to Northern Hanoi pronunciation";

function resolveVoiceLockAnchor(params: {
  voiceId: string;
  voiceLabel: string;
  voiceDescription: string;
  voiceType: string;
  voiceRegion?: string;
  customStyle: string;
  language: string;
}): VoiceLockAnchor {
  const {
    voiceId,
    voiceLabel,
    voiceDescription,
    voiceType,
    voiceRegion,
    customStyle,
    language,
  } = params;
  const combinedHint = `${voiceRegion ?? ""} ${voiceLabel} ${voiceDescription} ${customStyle}`.toLowerCase();

  let roleDesc = "adult speaker, natural balanced pitch and steady cadence";
  if (voiceType === "child") {
    roleDesc = "young Vietnamese child speaker, bright clear youthful timbre and steady cadence";
  } else if (voiceType === "female") {
    roleDesc = "adult female speaker, clear expressive timbre and steady baseline cadence";
  } else if (voiceType === "male") {
    roleDesc = "adult male speaker, grounded resonant timbre and steady baseline cadence";
  } else if (voiceType === "special") {
    roleDesc = "consistent cloned speaker persona preserving exact vocal timbre and baseline cadence";
  }

  if (language !== "vi") {
    return {
      regionLabelVi: `Giọng bản ngữ chuẩn (${language.toUpperCase()}) đồng nhất`,
      regionPromptEn: `Strictly consistent native ${language.toUpperCase()} pronunciation and regional accent throughout every word, never switching speaker identity or dialect`,
      personaPromptEn: `${voiceLabel} (${roleDesc})`,
    };
  }

  const normalizedRegion = (voiceRegion ?? "").trim().toLowerCase();
  if (
    normalizedRegion === "southern" ||
    /sài gòn|miền nam|nam bộ|tây nam bộ|gái nam|trai nam|southern|saigon|mekong/.test(
      combinedHint
    )
  ) {
    return {
      regionLabelVi: SOUTHERN_VI_DIRECTIVE,
      regionPromptEn: SOUTHERN_EN_DIRECTIVE,
      personaPromptEn: `${voiceLabel} (${roleDesc})`,
    };
  }

  if (
    normalizedRegion === "central" ||
    /đà nẵng|huế|miền trung|gái trung|trai trung|central/.test(combinedHint)
  ) {
    return {
      regionLabelVi: "Giọng tiếng Việt miền Trung nhẹ nhàng chuẩn, giữ nguyên âm sắc cố định",
      regionPromptEn:
        "Strictly consistent Central Vietnamese (Da Nang / miền Trung) accent on every single word; never drift to Northern or Southern Vietnamese accent",
      personaPromptEn: `${voiceLabel} (${roleDesc})`,
    };
  }

  if (
    normalizedRegion === "northern" ||
    /hà nội|bắc ninh|miền bắc|quan họ|gái bắc|trai bắc|northern|hanoi/.test(combinedHint)
  ) {
    return {
      regionLabelVi: "Giọng tiếng Việt miền Bắc (Hà Nội) chuẩn, giữ nguyên âm sắc cố định",
      regionPromptEn:
        "Strictly consistent Northern Vietnamese (Hanoi / miền Bắc) accent on every single word; never drift to Southern or Central Vietnamese accent",
      personaPromptEn: `${voiceLabel} (${roleDesc})`,
    };
  }

  if (voiceType === "special") {
    return {
      regionLabelVi: SOUTHERN_VI_DIRECTIVE,
      regionPromptEn: SOUTHERN_EN_DIRECTIVE,
      personaPromptEn: `${voiceLabel} (${roleDesc})`,
    };
  }

  const isSouthernDefault = voiceId === "Zephyr" || voiceId === "Puck";
  if (isSouthernDefault) {
    return {
      regionLabelVi: SOUTHERN_VI_DIRECTIVE,
      regionPromptEn: SOUTHERN_EN_DIRECTIVE,
      personaPromptEn: `${voiceLabel} (${roleDesc})`,
    };
  }

  return {
    regionLabelVi: "Giọng tiếng Việt miền Bắc (Hà Nội) chuẩn, giữ nguyên âm sắc cố định",
    regionPromptEn:
      "Strictly consistent Northern Vietnamese (Hanoi / miền Bắc) accent on every single word; never switch to Southern or Central accent",
    personaPromptEn: `${voiceLabel} (${roleDesc})`,
  };
}

// ============================================================================
// Pure Browser Uint8Array / DataView WAV Parser & Merger
// ============================================================================

interface ParsedWavPcm {
  pcm: Uint8Array;
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = window.atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + CHUNK_SIZE));
    binary += String.fromCharCode(...slice);
  }
  return window.btoa(binary);
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = "";
  for (let i = 0; i < len && start + i < bytes.length; i++) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function extractWavPcm(audioBase64: string): ParsedWavPcm {
  const bytes = base64ToUint8Array(audioBase64);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let sampleRate = 24000;
  let numChannels = 1;
  let bitsPerSample = 16;

  const isRiffWave =
    bytes.length >= 44 &&
    readAscii(bytes, 0, 4) === "RIFF" &&
    readAscii(bytes, 8, 4) === "WAVE";

  if (!isRiffWave) {
    return { pcm: bytes, sampleRate, numChannels, bitsPerSample };
  }

  let offset = 12;
  let dataChunk: Uint8Array | null = null;

  while (offset + 8 <= bytes.length) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataStart = offset + 8;
    const chunkDataEnd = Math.min(bytes.length, chunkDataStart + chunkSize);

    if (chunkId === "fmt " && chunkSize >= 16 && chunkDataStart + 16 <= bytes.length) {
      numChannels = view.getUint16(chunkDataStart + 2, true) || 1;
      sampleRate = view.getUint32(chunkDataStart + 4, true) || 24000;
      bitsPerSample = view.getUint16(chunkDataStart + 14, true) || 16;
    } else if (chunkId === "data") {
      dataChunk = bytes.subarray(chunkDataStart, chunkDataEnd);
    }

    offset = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  return {
    pcm: dataChunk ?? bytes.subarray(44),
    sampleRate,
    numChannels,
    bitsPerSample,
  };
}

function mergePcmSegmentsToWav(
  clips: Array<{ pcm: Uint8Array; pauseAfterMs: number }>,
  sampleRate = 24000,
  numChannels = 1,
  bitsPerSample = 16
): string {
  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;

  const parts: Uint8Array[] = [];
  let pcmTotalLen = 0;

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    if (clip.pcm.length > 0) {
      parts.push(clip.pcm);
      pcmTotalLen += clip.pcm.length;
    }
    if (i < clips.length - 1 && clip.pauseAfterMs > 0) {
      const silenceSamples = Math.round((sampleRate * clip.pauseAfterMs) / 1000);
      const silenceBytes = silenceSamples * blockAlign;
      if (silenceBytes > 0) {
        parts.push(new Uint8Array(silenceBytes));
        pcmTotalLen += silenceBytes;
      }
    }
  }

  const outBytes = new Uint8Array(44 + pcmTotalLen);
  const view = new DataView(outBytes.buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + pcmTotalLen, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, pcmTotalLen, true);

  let writeOffset = 44;
  for (const part of parts) {
    outBytes.set(part, writeOffset);
    writeOffset += part.length;
  }

  return uint8ArrayToBase64(outBytes);
}

// ============================================================================
// Emotion & Dialogue Segmentation Logic
// ============================================================================

function inferPunctuationFallbackSegment(
  rawSegment: string,
  speakerRole: SpeakerRole = "NARRATOR",
  characterId: string = speakerRole
): EmotionSegment {
  const trimmed = rawSegment.trim();
  const hasEllipsis = /\.{3}|…/.test(trimmed);
  const hasExclamation = /!/.test(trimmed);
  const hasQuestion = /\?/.test(trimmed);

  if (hasEllipsis) {
    return {
      characterId,
      speakerRole,
      text: trimmed,
      emotion: "melancholic",
      stylePrompt:
        "Soft, tender, slightly choked-up reflective voice with heartfelt emotion and unhurried pauses",
      pauseAfterMs: 320,
      pitchBias: -1,
      speedFactor: 0.92,
    };
  }
  if (hasExclamation) {
    return {
      characterId,
      speakerRole,
      text: trimmed,
      emotion: "excited",
      stylePrompt:
        "Expressive, energetic, emotionally charged delivery with clear dynamic emphasis",
      pauseAfterMs: 200,
      pitchBias: 1,
      speedFactor: 1.05,
    };
  }
  if (hasQuestion) {
    return {
      characterId,
      speakerRole,
      text: trimmed,
      emotion: "curious",
      stylePrompt:
        "Natural inquisitive inflection, attentive and conversational rising tone",
      pauseAfterMs: 220,
      pitchBias: 0,
      speedFactor: 1.0,
    };
  }
  return {
    characterId,
    speakerRole,
    text: trimmed,
    emotion: "neutral",
    stylePrompt: "Natural, clear, well-paced expressive narration",
    pauseAfterMs: 160,
    pitchBias: 0,
    speedFactor: 1.0,
  };
}

const SMART_CHUNK_MAX_CHARS = 580;

function coalesceSameEmotionSegments(
  segments: EmotionSegment[],
  rawOriginalText: string,
  hasDialogue = false
): EmotionSegment[] {
  if (segments.length <= 1) return segments;

  const firstChar = segments[0].characterId;
  const firstRole = segments[0].speakerRole;
  const firstEmotion = segments[0].emotion;
  const isSingleUniformSpeakerAndEmotion =
    !hasDialogue &&
    segments.every(
      (s) =>
        s.characterId === firstChar &&
        s.speakerRole === firstRole &&
        s.emotion === firstEmotion
    );
  const trimmedOriginal = rawOriginalText.trim();

  if (isSingleUniformSpeakerAndEmotion && trimmedOriginal.length <= 4500) {
    return [
      {
        characterId: firstChar,
        speakerRole: firstRole,
        text: trimmedOriginal,
        emotion: firstEmotion,
        stylePrompt: segments[0].stylePrompt,
        pauseAfterMs: segments[segments.length - 1].pauseAfterMs,
        pitchBias: segments[0].pitchBias,
        speedFactor: segments[0].speedFactor,
      },
    ];
  }

  const merged: EmotionSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.characterId === seg.characterId &&
      prev.speakerRole === seg.speakerRole &&
      prev.emotion === seg.emotion &&
      prev.text.length + 1 + seg.text.length <= SMART_CHUNK_MAX_CHARS
    ) {
      prev.text = `${prev.text} ${seg.text}`;
      prev.pauseAfterMs = seg.pauseAfterMs;
    } else {
      merged.push({ ...seg });
    }
  }

  for (let i = 0; i < merged.length - 1; i++) {
    if (
      merged[i].characterId !== merged[i + 1].characterId ||
      merged[i].speakerRole !== merged[i + 1].speakerRole
    ) {
      merged[i].pauseAfterMs = Math.min(390, Math.max(260, merged[i].pauseAfterMs || 320));
    }
  }

  return merged;
}

const FALLBACK_NARRATOR_PREFIX_RE =
  /^(người dẫn chuyện|dẫn chuyện|narrator|tác giả|lời dẫn)\s*$/iu;

const VI_MALE_TITLE_TOKENS = new Set([
  "ông",
  "anh",
  "chàng",
  "bố",
  "cha",
  "ba",
  "chú",
  "thầy",
  "cậu",
  "lão",
  "nam",
]);

const VI_FEMALE_TITLE_TOKENS = new Set([
  "bà",
  "mẹ",
  "má",
  "cô",
  "chị",
  "dì",
  "mợ",
  "thím",
  "nàng",
  "nữ",
  "em",
]);

const VI_MALE_GIVEN_NAMES = new Set([
  "tuấn",
  "minh",
  "hùng",
  "dũng",
  "hải",
  "hoàng",
  "huy",
  "cường",
  "thắng",
  "long",
  "đức",
  "sơn",
  "phước",
  "tùng",
  "hiếu",
  "mạnh",
  "khoa",
  "khang",
  "phong",
  "quân",
  "tài",
  "thịnh",
  "vinh",
  "quang",
  "tân",
  "kiên",
  "bảo",
  "phúc",
  "đạt",
  "tú",
]);

const VI_FEMALE_GIVEN_NAMES = new Set([
  "linh",
  "lan",
  "mai",
  "ngọc",
  "hương",
  "hoa",
  "thảo",
  "trang",
  "hà",
  "vy",
  "nhi",
  "nhung",
  "trâm",
  "thúy",
  "hằng",
  "hạnh",
  "phương",
  "vân",
  "ngân",
  "nguyệt",
  "yến",
  "trinh",
  "thư",
  "ly",
  "chi",
  "như",
  "diễm",
  "quyên",
]);

const VI_BOY_CHILD_NAMES = new Set([
  "bo",
  "tèo",
  "sóc",
  "gấu",
  "bi",
  "nam",
  "bin",
  "tý",
  "tủn",
  "cò",
  "cu",
  "bơ",
]);

const VI_GIRL_CHILD_NAMES = new Set([
  "bún",
  "na",
  "mầm",
  "dâu",
  "su",
  "linh",
  "ngọc",
  "mèo",
  "bông",
  "sữa",
  "chíp",
  "cốm",
  "thỏ",
]);

const VI_SENIOR_TOKENS = new Set([
  "ông",
  "bà",
  "cụ",
  "lão",
  "senior",
  "elder",
  "elderly",
  "grandfather",
  "grandmother",
]);

const VI_ADULT_TOKENS = new Set([
  "bố",
  "mẹ",
  "ba",
  "má",
  "chú",
  "cô",
  "bác",
  "thầy",
  "dì",
  "cậu",
  "mợ",
  "thím",
]);

const VI_CHILD_TOKENS = new Set([
  "bé",
  "cháu",
  "nhóc",
  "child",
  "kid",
  "tèo",
  "bún",
]);

function extractLowerUnicodeTokens(rawText: string): string[] {
  return rawText.normalize("NFC").trim().toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function normalizeCharacterId(raw: unknown, fallback = "NARRATOR"): string {
  if (typeof raw !== "string") return fallback;
  const ascii = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return ascii || fallback;
}

function inferVietnameseGenderFromHint(rawHint: string): CharacterGender | null {
  const nfcLower = rawHint.normalize("NFC").trim().toLowerCase();
  if (!nfcLower) return null;
  if (FALLBACK_NARRATOR_PREFIX_RE.test(nfcLower)) return "neutral";
  if (/\(\s*nam\s*\)|nhân\s+vật\s+nam|\bmale\b/iu.test(nfcLower)) return "male";
  if (/\(\s*nữ\s*\)|nhân\s+vật\s+nữ|\bfemale\b/iu.test(nfcLower)) return "female";

  const tokens = extractLowerUnicodeTokens(nfcLower);
  if (tokens.length === 0) return null;

  const first = tokens[0];
  const second = tokens[1] ?? "";

  if (first === "cụ") {
    if (second === "bà") return "female";
    if (second === "ông") return "male";
  }
  if (first === "bác") {
    if (second === "gái" || second === "bà") return "female";
    if (second === "trai" || second === "ông") return "male";
  }
  if (first === "em") {
    if (second === "trai") return "male";
    return "female";
  }
  if (first === "bé") {
    if (second && VI_GIRL_CHILD_NAMES.has(second)) return "female";
    if (second && VI_BOY_CHILD_NAMES.has(second)) return "male";
  }

  if (VI_FEMALE_TITLE_TOKENS.has(first)) return "female";
  if (VI_MALE_TITLE_TOKENS.has(first)) return "male";

  if (VI_FEMALE_GIVEN_NAMES.has(first)) return "female";
  if (VI_MALE_GIVEN_NAMES.has(first)) return "male";

  const asciiId = normalizeCharacterId(rawHint, "");
  if (/^(?:ONG|CU_ONG|ANH|BO|CHA|CHU|THAY|CAU|LAO|BE_BO|BE_TEO|BE_SOC|BE_GAU|BE_BI|MALE|NAM)(?:_|$)/.test(asciiId)) {
    return "male";
  }
  if (/^(?:CU_BA|ME|MA|CO|CHI|DI|MO|THIM|NU|NANG|BE_BUN|BE_NA|BE_MAM|BE_DAU|BE_SU|FEMALE)(?:_|$)/.test(asciiId)) {
    return "female";
  }
  if (/^BA(?:_|$)/.test(asciiId) && /\bbà\b/iu.test(nfcLower)) {
    return "female";
  }

  return null;
}

function stripOuterDialogueQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("“") && trimmed.endsWith("”"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeCharacterGender(
  raw: unknown,
  fallbackRole?: SpeakerRole
): CharacterGender {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "male" || lower === "nam" || lower === "man" || lower === "boy") {
      return "male";
    }
    if (lower === "female" || lower === "nữ" || lower === "nu" || lower === "woman" || lower === "girl") {
      return "female";
    }
    if (lower === "neutral") return "neutral";
  }
  if (fallbackRole === "MALE") return "male";
  if (fallbackRole === "FEMALE") return "female";
  return "neutral";
}

function normalizeAgeGroup(raw: unknown, hintText = ""): CharacterAgeGroup {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "child" || lower === "kid" || lower === "trẻ em") return "child";
    if (lower === "young_adult" || lower === "young" || lower === "thanh niên") return "young_adult";
    if (lower === "senior" || lower === "elder" || lower === "elderly" || lower === "người già") {
      return "senior";
    }
    if (lower === "adult" || lower === "trưởng thành") return "adult";
  }
  const tokens = extractLowerUnicodeTokens(hintText);
  if (tokens.some((t) => VI_CHILD_TOKENS.has(t))) return "child";
  if (tokens.some((t) => VI_SENIOR_TOKENS.has(t))) return "senior";
  if (tokens.some((t) => VI_ADULT_TOKENS.has(t))) return "adult";
  return "young_adult";
}

function getAgePitchBiasBase(ageGroup: CharacterAgeGroup): number {
  if (ageGroup === "child") return 7;
  if (ageGroup === "senior") return -2;
  return 0;
}

function buildDefaultAgeStylePrompt(gender: CharacterGender, ageGroup: CharacterAgeGroup): string {
  if (ageGroup === "senior") {
    if (gender === "male") {
      return "Giọng nam giới lớn tuổi, trầm khàn ấm áp, chậm rãi từng trải, deep weathered elder male cadence";
    }
    if (gender === "female") {
      return "Giọng nữ giới lớn tuổi, hiền hậu dịu dàng từ tốn, gentle warm elder female cadence";
    }
    return "Giọng người lớn tuổi điềm đạm, sâu lắng, calm elder narrator";
  }
  if (ageGroup === "child") {
    if (gender === "male") {
      return "Giọng nam giới nhỏ tuổi, bé trai hồn nhiên sáng rõ lém lỉnh, bright youthful boy voice";
    }
    if (gender === "female") {
      return "Giọng nữ giới nhỏ tuổi, bé gái trong trẻo ngọt ngào hồn nhiên, bright cheerful young girl voice";
    }
    return "Giọng trẻ em hồn nhiên, tươi sáng, youthful childlike tone";
  }
  if (ageGroup === "young_adult") {
    if (gender === "male") {
      return "Giọng nam giới trẻ trung, tự nhiên truyền cảm, natural expressive young male voice";
    }
    if (gender === "female") {
      return "Giọng nữ giới trẻ trung, mềm mại giàu cảm xúc, soft expressive young female voice";
    }
  }
  if (gender === "male") {
    return "Giọng nam giới trưởng thành ấm áp, vững chãi tự nhiên, grounded adult male voice";
  }
  if (gender === "female") {
    return "Giọng nữ giới trưởng thành dịu dàng, rõ ràng truyền cảm, composed warm adult female voice";
  }
  return "Giọng kể chuyện tự nhiên, rõ ràng truyền cảm, clear storytelling voice";
}

function isVoiceCompatibleWithGender(voice: AvailableVoiceOption, gender: CharacterGender): boolean {
  if (gender === "male") {
    return (
      MALE_GEMINI_VOICES.has(voice.apiId) &&
      (voice.type === "male" || voice.type === "child")
    );
  }
  if (gender === "female") {
    return (
      FEMALE_GEMINI_VOICES.has(voice.apiId) &&
      (voice.type === "female" || voice.type === "child")
    );
  }
  return ALLOWED_VOICES.has(voice.apiId);
}

function getFallbackVoiceCatalogBuckets(catalogVoices: AvailableVoiceOption[]): {
  firstMaleVoice: AvailableVoiceOption;
  firstFemaleVoice: AvailableVoiceOption;
  defaultVoice: AvailableVoiceOption;
} {
  const firstMaleVoice =
    catalogVoices.find((v) => v.type === "male" && MALE_GEMINI_VOICES.has(v.apiId)) ??
    catalogVoices.find((v) => isVoiceCompatibleWithGender(v, "male")) ??
    DEFAULT_VI_VOICES.find((v) => v.type === "male")!;

  const firstFemaleVoice =
    catalogVoices.find((v) => v.type === "female" && FEMALE_GEMINI_VOICES.has(v.apiId)) ??
    catalogVoices.find((v) => isVoiceCompatibleWithGender(v, "female")) ??
    DEFAULT_VI_VOICES.find((v) => v.type === "female")!;

  const defaultVoice = catalogVoices[0] ?? firstFemaleVoice;
  return { firstMaleVoice, firstFemaleVoice, defaultVoice };
}

const AGE_API_VOICE_PRIORITY: Record<
  "male" | "female",
  Record<CharacterAgeGroup, string[]>
> = {
  male: {
    senior: ["Charon", "Orus", "Fenrir", "Puck"],
    adult: ["Fenrir", "Orus", "Charon", "Puck"],
    young_adult: ["Puck", "Fenrir", "Orus", "Charon"],
    child: ["Puck", "Fenrir", "Charon"],
  },
  female: {
    senior: ["Kore", "Leda", "Aoede", "Zephyr"],
    adult: ["Kore", "Leda", "Zephyr", "Aoede"],
    young_adult: ["Aoede", "Zephyr", "Kore", "Leda"],
    child: ["Zephyr", "Kore", "Aoede"],
  },
};

function pickPreferredAgeVoiceFromCatalog(params: {
  gender: "male" | "female";
  ageGroup: CharacterAgeGroup;
  catalogVoices: AvailableVoiceOption[];
  usedAppVoiceIds?: Set<string>;
}): AvailableVoiceOption | undefined {
  const { gender, ageGroup, catalogVoices, usedAppVoiceIds } = params;
  const pool = catalogVoices.filter(
    (v) =>
      isVoiceCompatibleWithGender(v, gender) &&
      (ageGroup === "child" ? v.type === "child" : v.type !== "child")
  );
  const effectivePool =
    pool.length > 0
      ? pool
      : catalogVoices.filter((v) => isVoiceCompatibleWithGender(v, gender));

  for (const preferredApiId of AGE_API_VOICE_PRIORITY[gender][ageGroup]) {
    const matching = effectivePool.filter((v) => v.apiId === preferredApiId);
    if (matching.length === 0) continue;
    const unused = usedAppVoiceIds
      ? matching.find((v) => !usedAppVoiceIds.has(v.id))
      : undefined;
    return unused ?? matching[0];
  }
  return (
    (usedAppVoiceIds
      ? effectivePool.find((v) => !usedAppVoiceIds.has(v.id))
      : undefined) ?? effectivePool[0]
  );
}

function pickCatalogVoiceForCharacter(params: {
  gender: CharacterGender;
  ageGroup: CharacterAgeGroup;
  requestedAppVoiceId?: string;
  requestedVoiceName?: string;
  catalogVoices: AvailableVoiceOption[];
  defaultNarratorVoice: string;
  defaultNarratorLabel?: string;
  preferUnusedOnFallback?: boolean;
  usedAppVoiceIds?: Set<string>;
}): AvailableVoiceOption {
  const {
    gender,
    ageGroup,
    requestedAppVoiceId,
    requestedVoiceName,
    catalogVoices,
    defaultNarratorVoice,
    defaultNarratorLabel,
    usedAppVoiceIds,
  } = params;

  const { firstMaleVoice, firstFemaleVoice, defaultVoice } =
    getFallbackVoiceCatalogBuckets(catalogVoices);

  const trimmedAppId = (requestedAppVoiceId ?? "").trim();
  const trimmedVoiceName = (requestedVoiceName ?? "").trim();

  if (trimmedAppId) {
    const byId = catalogVoices.find((v) => v.id.toLowerCase() === trimmedAppId.toLowerCase());
    if (byId && isVoiceCompatibleWithGender(byId, gender)) {
      return byId;
    }
    const byName = catalogVoices.find(
      (v) => v.name.toLowerCase() === trimmedAppId.toLowerCase()
    );
    if (byName && isVoiceCompatibleWithGender(byName, gender)) {
      return byName;
    }
  }

  if (trimmedVoiceName && ALLOWED_VOICES.has(trimmedVoiceName)) {
    const matchesGenderApi =
      gender === "male"
        ? MALE_GEMINI_VOICES.has(trimmedVoiceName)
        : gender === "female"
          ? FEMALE_GEMINI_VOICES.has(trimmedVoiceName)
          : true;
    if (matchesGenderApi) {
      const matchingApi = catalogVoices.filter(
        (v) =>
          v.apiId === trimmedVoiceName &&
          isVoiceCompatibleWithGender(v, gender) &&
          (ageGroup === "child" ? v.type === "child" : v.type !== "child")
      );
      const preferredMatch =
        (usedAppVoiceIds
          ? matchingApi.find((v) => !usedAppVoiceIds.has(v.id))
          : undefined) ?? matchingApi[0];
      if (preferredMatch) return preferredMatch;
    }
  }

  if (gender === "neutral") {
    const userCatalogVoice =
      (defaultNarratorLabel
        ? catalogVoices.find(
            (v) => v.name === defaultNarratorLabel && v.apiId === defaultNarratorVoice
          )
        : undefined) ?? catalogVoices.find((v) => v.apiId === defaultNarratorVoice);
    if (userCatalogVoice) return userCatalogVoice;
    return defaultVoice;
  }

  return (
    pickPreferredAgeVoiceFromCatalog({
      gender,
      ageGroup,
      catalogVoices,
      usedAppVoiceIds,
    }) ?? (gender === "male" ? firstMaleVoice : firstFemaleVoice)
  );
}

function resolveCharacterProfiles(params: {
  rawCharacters: unknown;
  segments: EmotionSegment[];
  hasDialogue: boolean;
  catalogVoices: AvailableVoiceOption[];
  defaultNarratorVoice: string;
  defaultNarratorLabel: string;
  preferUserNarratorVoice: boolean;
}): CharacterVoiceProfile[] {
  const {
    rawCharacters,
    segments,
    hasDialogue,
    catalogVoices,
    defaultNarratorVoice,
    defaultNarratorLabel,
    preferUserNarratorVoice,
  } = params;

  const usedAppVoiceIds = new Set<string>();
  const profileMap = new Map<string, CharacterVoiceProfile>();
  const { defaultVoice } = getFallbackVoiceCatalogBuckets(catalogVoices);

  const resolveNarratorCatalogVoice = (): AvailableVoiceOption => {
    const byLabel = catalogVoices.find(
      (v) => v.name === defaultNarratorLabel && v.apiId === defaultNarratorVoice
    );
    if (byLabel) return byLabel;
    const byApiId = catalogVoices.find((v) => v.apiId === defaultNarratorVoice);
    if (byApiId) return byApiId;
    if (ALLOWED_VOICES.has(defaultNarratorVoice)) {
      return {
        id: "user-selected",
        apiId: defaultNarratorVoice,
        name: defaultNarratorLabel || defaultNarratorVoice,
        description: "Giọng đọc chính trên ứng dụng",
        type: MALE_GEMINI_VOICES.has(defaultNarratorVoice) ? "male" : "female",
      };
    }
    return defaultVoice;
  };

  const rawList = Array.isArray(rawCharacters) ? rawCharacters : [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const displayName =
      typeof obj.displayName === "string" && obj.displayName.trim()
        ? obj.displayName.trim().slice(0, 48)
        : "Nhân vật";
    const characterId = normalizeCharacterId(
      obj.characterId,
      normalizeCharacterId(displayName, "CHAR")
    );
    if (profileMap.has(characterId)) continue;

    const matchingSeg = segments.find((s) => s.characterId === characterId);
    let gender = normalizeCharacterGender(obj.gender, matchingSeg?.speakerRole);
    if (characterId !== "NARRATOR") {
      const nameLockedGender =
        inferVietnameseGenderFromHint(displayName) ??
        inferVietnameseGenderFromHint(characterId);
      if (nameLockedGender === "male" || nameLockedGender === "female") {
        gender = nameLockedGender;
      }
    }
    const ageGroup = normalizeAgeGroup(obj.ageGroup, displayName);
    const rawAppVoiceId = typeof obj.appVoiceId === "string" ? obj.appVoiceId.trim() : "";
    const rawVoice = typeof obj.voiceName === "string" ? obj.voiceName.trim() : "";

    const matchedVoice =
      characterId === "NARRATOR" && preferUserNarratorVoice
        ? resolveNarratorCatalogVoice()
        : pickCatalogVoiceForCharacter({
            gender,
            ageGroup,
            requestedAppVoiceId: rawAppVoiceId,
            requestedVoiceName: rawVoice,
            catalogVoices,
            defaultNarratorVoice,
            defaultNarratorLabel,
            usedAppVoiceIds,
          });

    usedAppVoiceIds.add(matchedVoice.id);

    const rawAgeStyle =
      typeof obj.ageStylePrompt === "string" && obj.ageStylePrompt.trim()
        ? obj.ageStylePrompt.trim().slice(0, 140)
        : "";
    const ageStylePrompt =
      gender === "male"
        ? rawAgeStyle && /^giọng\s+nam/i.test(rawAgeStyle)
          ? rawAgeStyle
          : `${buildDefaultAgeStylePrompt("male", ageGroup)}${rawAgeStyle ? `, ${rawAgeStyle}` : ""}`
        : gender === "female"
          ? rawAgeStyle && /^giọng\s+nữ/i.test(rawAgeStyle)
            ? rawAgeStyle
            : `${buildDefaultAgeStylePrompt("female", ageGroup)}${rawAgeStyle ? `, ${rawAgeStyle}` : ""}`
          : rawAgeStyle || buildDefaultAgeStylePrompt(gender, ageGroup);

    const defaultPersona =
      gender === "male"
        ? `Consistent ${ageGroup.replace("_", " ")} male speaker (${displayName}), using ${matchedVoice.name}, ${ageStylePrompt}`
        : gender === "female"
          ? `Consistent ${ageGroup.replace("_", " ")} female speaker (${displayName}), using ${matchedVoice.name}, ${ageStylePrompt}`
          : `Consistent storyteller narrator (${displayName}), using ${matchedVoice.name}, steady clear cadence`;

    const personaPromptEn =
      typeof obj.personaPromptEn === "string" && obj.personaPromptEn.trim()
        ? obj.personaPromptEn.trim().slice(0, 180)
        : defaultPersona;

    profileMap.set(characterId, {
      characterId,
      displayName,
      gender,
      ageGroup,
      appVoiceId: matchedVoice.id,
      appVoiceName: matchedVoice.name,
      appVoiceDescription: matchedVoice.description,
      voiceName: matchedVoice.apiId,
      ageStylePrompt,
      personaPromptEn,
      pitchBiasBase:
        matchedVoice.pitchAdjust !== undefined
          ? matchedVoice.pitchAdjust
          : getAgePitchBiasBase(ageGroup),
    });
  }

  for (const seg of segments) {
    if (profileMap.has(seg.characterId)) continue;
    let gender = normalizeCharacterGender(undefined, seg.speakerRole);
    if (seg.characterId !== "NARRATOR") {
      const idLockedGender = inferVietnameseGenderFromHint(seg.characterId);
      if (idLockedGender === "male" || idLockedGender === "female") {
        gender = idLockedGender;
      }
    }
    const ageGroup: CharacterAgeGroup =
      seg.characterId === "NARRATOR" ? "adult" : normalizeAgeGroup(undefined, seg.characterId);
    const matchedVoice =
      seg.characterId === "NARRATOR" && preferUserNarratorVoice
        ? resolveNarratorCatalogVoice()
        : pickCatalogVoiceForCharacter({
            gender,
            ageGroup,
            catalogVoices,
            defaultNarratorVoice,
            defaultNarratorLabel,
            preferUnusedOnFallback: true,
            usedAppVoiceIds,
          });
    usedAppVoiceIds.add(matchedVoice.id);

    const ageStylePrompt = buildDefaultAgeStylePrompt(gender, ageGroup);
    const displayName =
      seg.characterId === "NARRATOR"
        ? "Người dẫn chuyện"
        : seg.speakerRole === "MALE"
          ? "Nhân vật Nam"
          : seg.speakerRole === "FEMALE"
            ? "Nhân vật Nữ"
            : seg.characterId;

    profileMap.set(seg.characterId, {
      characterId: seg.characterId,
      displayName,
      gender,
      ageGroup,
      appVoiceId: matchedVoice.id,
      appVoiceName: matchedVoice.name,
      appVoiceDescription: matchedVoice.description,
      voiceName: matchedVoice.apiId,
      ageStylePrompt,
      personaPromptEn:
        gender === "male"
          ? `Consistent male speaker persona (${matchedVoice.name}), steady masculine timbre`
          : gender === "female"
            ? `Consistent female speaker persona (${matchedVoice.name}), gentle feminine timbre`
            : `Consistent narrator persona (${matchedVoice.name}), clear steady cadence`,
      pitchBiasBase:
        matchedVoice.pitchAdjust !== undefined
          ? matchedVoice.pitchAdjust
          : getAgePitchBiasBase(ageGroup),
    });
  }

  if (hasDialogue) {
    for (const seg of segments) {
      const profile = profileMap.get(seg.characterId);
      if (!profile) continue;
      if (profile.characterId === "NARRATOR" && profile.gender === "neutral") {
        seg.speakerRole = "NARRATOR";
      } else if (profile.gender === "male") {
        seg.speakerRole = "MALE";
      } else if (profile.gender === "female") {
        seg.speakerRole = "FEMALE";
      }
    }
  }

  return Array.from(profileMap.values());
}

function splitTextFallback(
  rawText: string,
  options: {
    detectEmotion?: boolean;
    detectDialogue?: boolean;
    catalogVoices?: AvailableVoiceOption[];
    defaultNarratorVoice?: string;
    defaultNarratorLabel?: string;
    preferUserNarratorVoice?: boolean;
  } = {}
): {
  hasDialogue: boolean;
  characters: CharacterVoiceProfile[];
  segments: EmotionSegment[];
} {
  const {
    detectEmotion = true,
    detectDialogue = true,
    catalogVoices = DEFAULT_VI_VOICES,
    defaultNarratorVoice = "Kore",
    defaultNarratorLabel = "Mai Linh (Hà Nội)",
    preferUserNarratorVoice = true,
  } = options;
  const cleaned = rawText.trim();
  if (!cleaned) return { hasDialogue: false, characters: [], segments: [] };

  const lines = cleaned
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const initial: EmotionSegment[] = [];
  const rawCharMap = new Map<
    string,
    {
      characterId: string;
      displayName: string;
      gender: CharacterGender;
      ageGroup: CharacterAgeGroup;
      appVoiceId: string;
      voiceName: string;
      ageStylePrompt: string;
    }
  >();
  const detectedRoles = new Set<SpeakerRole>();
  const usedFallbackAppIds = new Set<string>();
  let alternateGender: CharacterGender = "female";

  const registerChar = (
    characterId: string,
    displayName: string,
    gender: CharacterGender,
    ageGroup: CharacterAgeGroup
  ) => {
    if (rawCharMap.has(characterId)) return;
    const picked = pickCatalogVoiceForCharacter({
      gender,
      ageGroup,
      catalogVoices,
      defaultNarratorVoice,
      defaultNarratorLabel,
      preferUnusedOnFallback: true,
      usedAppVoiceIds: usedFallbackAppIds,
    });
    usedFallbackAppIds.add(picked.id);
    rawCharMap.set(characterId, {
      characterId,
      displayName,
      gender,
      ageGroup,
      appVoiceId: picked.id,
      voiceName: picked.apiId,
      ageStylePrompt: buildDefaultAgeStylePrompt(gender, ageGroup),
    });
  };

  for (const line of lines) {
    let lineRole: SpeakerRole = "NARRATOR";
    let lineCharId = "NARRATOR";
    let lineBody = line;

    if (detectDialogue) {
      const prefixMatch = line.match(/^([A-ZÀ-Ỹa-zà-ỹ0-9 _()-]{1,28})\s*[:\-–]\s+(.+)$/);
      if (prefixMatch) {
        const rawSpeaker = prefixMatch[1].trim();
        const bodyPart = stripOuterDialogueQuotes(prefixMatch[2]);

        if (FALLBACK_NARRATOR_PREFIX_RE.test(rawSpeaker)) {
          lineRole = "NARRATOR";
          lineCharId = "NARRATOR";
          lineBody = bodyPart;
        } else {
          const detectedGender = inferVietnameseGenderFromHint(rawSpeaker);
          const inferredAgeGroup = normalizeAgeGroup(undefined, rawSpeaker);
          if (detectedGender === "male") {
            lineRole = "MALE";
            lineCharId = normalizeCharacterId(rawSpeaker, "MALE");
            lineBody = bodyPart;
            registerChar(lineCharId, rawSpeaker, "male", inferredAgeGroup);
          } else if (detectedGender === "female") {
            lineRole = "FEMALE";
            lineCharId = normalizeCharacterId(rawSpeaker, "FEMALE");
            lineBody = bodyPart;
            registerChar(lineCharId, rawSpeaker, "female", inferredAgeGroup);
          } else {
            lineCharId = normalizeCharacterId(rawSpeaker, "SPEAKER");
            const existingChar = rawCharMap.get(lineCharId);
            const fallbackAltGender = existingChar
              ? existingChar.gender
              : alternateGender;
            if (!existingChar) {
              alternateGender = fallbackAltGender === "female" ? "male" : "female";
              registerChar(
                lineCharId,
                rawSpeaker,
                fallbackAltGender,
                inferredAgeGroup
              );
            }
            lineRole = fallbackAltGender === "male" ? "MALE" : "FEMALE";
            lineBody = bodyPart;
          }
        }
      }
    }

    if (!lineBody) continue;
    detectedRoles.add(lineRole);

    if (!detectEmotion) {
      initial.push({
        characterId: lineCharId,
        speakerRole: lineRole,
        text: lineBody,
        emotion: "neutral",
        stylePrompt: "Natural, clear, well-paced expressive narration",
        pauseAfterMs: 160,
        pitchBias: 0,
        speedFactor: 1.0,
      });
      continue;
    }

    const sentences = lineBody
      .split(/(?<=[.!?…]+)\s+/)
      .map((p) => p.trim())
      .filter(Boolean);

    if (sentences.length === 0) {
      initial.push(inferPunctuationFallbackSegment(lineBody, lineRole, lineCharId));
    } else {
      for (const s of sentences) {
        initial.push(inferPunctuationFallbackSegment(s, lineRole, lineCharId));
      }
    }
  }

  if (initial.length === 0) {
    return {
      hasDialogue: false,
      characters: [],
      segments: [inferPunctuationFallbackSegment(cleaned, "NARRATOR", "NARRATOR")],
    };
  }

  const distinctChars = new Set(initial.map((s) => s.characterId));
  const hasDialogue =
    detectDialogue &&
    (detectedRoles.has("MALE") ||
      detectedRoles.has("FEMALE") ||
      detectedRoles.size > 1 ||
      distinctChars.size > 1);

  const coalesced = coalesceSameEmotionSegments(initial, cleaned, hasDialogue);
  const characters = resolveCharacterProfiles({
    rawCharacters: Array.from(rawCharMap.values()),
    segments: coalesced,
    hasDialogue,
    catalogVoices,
    defaultNarratorVoice,
    defaultNarratorLabel,
    preferUserNarratorVoice: hasDialogue ? preferUserNarratorVoice : true,
  });

  return {
    hasDialogue,
    characters,
    segments: coalesced,
  };
}

const emotionAnalysisCache = new Map<string, EmotionAnalysisResult>();
const MAX_EMOTION_CACHE_SIZE = 60;

function getCachedEmotionAnalysis(key: string): EmotionAnalysisResult | undefined {
  const hit = emotionAnalysisCache.get(key);
  if (!hit) return undefined;
  emotionAnalysisCache.delete(key);
  emotionAnalysisCache.set(key, hit);
  return hit;
}

function setCachedEmotionAnalysis(key: string, value: EmotionAnalysisResult): void {
  if (emotionAnalysisCache.has(key)) {
    emotionAnalysisCache.delete(key);
  } else if (emotionAnalysisCache.size >= MAX_EMOTION_CACHE_SIZE) {
    const oldestKey = emotionAnalysisCache.keys().next().value;
    if (oldestKey) emotionAnalysisCache.delete(oldestKey);
  }
  emotionAnalysisCache.set(key, value);
}

function normalizeSpeakerRole(raw: unknown): SpeakerRole {
  if (typeof raw !== "string") return "NARRATOR";
  const upper = raw.trim().toUpperCase();
  if (upper === "MALE" || upper === "NAM" || upper === "MAN" || upper === "BOY") {
    return "MALE";
  }
  if (upper === "FEMALE" || upper === "NỮ" || upper === "NU" || upper === "WOMAN" || upper === "GIRL") {
    return "FEMALE";
  }
  return "NARRATOR";
}

async function analyzeEmotionSegments(params: {
  text: string;
  voiceId: string;
  voiceLabel: string;
  voiceDescription: string;
  voiceType: string;
  useVoiceDesign: boolean;
  language: string;
  voiceAnchor: VoiceLockAnchor;
  customStyle: string;
  detectEmotion: boolean;
  detectDialogue: boolean;
  catalogVoices: AvailableVoiceOption[];
}): Promise<EmotionAnalysisResult> {
  const {
    text,
    voiceId,
    voiceLabel,
    voiceDescription,
    voiceType,
    useVoiceDesign,
    language,
    voiceAnchor,
    customStyle,
    detectEmotion,
    detectDialogue,
    catalogVoices,
  } = params;
  const trimmed = text.trim();
  const fallbackVoiceSummary = `${voiceAnchor.regionPromptEn}; single consistent speaker: ${voiceAnchor.personaPromptEn}`;
  const isClonedVoiceSelected = useVoiceDesign || voiceType === "special";
  const preferUserNarratorVoice = !isClonedVoiceSelected;

  if (!trimmed) {
    return {
      hasDialogue: false,
      voiceLockSummary: fallbackVoiceSummary,
      characters: [],
      segments: [],
    };
  }

  const catalogSignature = catalogVoices.map((v) => `${v.id}:${v.apiId}:${v.type}`).join(",");
  const emotionCacheKey = JSON.stringify([
    "v7-strict-gender",
    trimmed,
    voiceId,
    voiceLabel,
    voiceType,
    isClonedVoiceSelected,
    voiceAnchor.regionLabelVi,
    customStyle,
    language,
    detectEmotion,
    detectDialogue,
    catalogSignature,
  ]);
  const cachedAnalysis = getCachedEmotionAnalysis(emotionCacheKey);
  if (cachedAnalysis) {
    return cachedAnalysis;
  }

  const nonWsOriginal = trimmed.replace(/\s+/g, "").length;
  const strippedLabelsNonWs = trimmed
    .replace(/(?:^|\n)\s*[^\n:]{1,28}:\s*/g, " ")
    .replace(/(?:^|\n)\s*[-–—]\s+/g, " ")
    .replace(/["“”«»]/g, "")
    .replace(/\s+/g, "").length;

  try {
    const southernRule =
      language === "vi" && detectDialogue
        ? `When dialogue is present (hasDialogue = true), ALL roles and characters (NARRATOR, MALE, FEMALE) MUST be strictly locked to Southern Vietnamese (Saigon / miền Nam) pronunciation so dialogue never drifts to Northern Hanoi accent.`
        : `Locked Accent/Region: ${voiceAnchor.regionPromptEn} (${voiceAnchor.regionLabelVi}).`;

    const catalogPromptText = formatCatalogForPrompt(catalogVoices);
    const dialogueSection = detectDialogue
      ? `1. DYNAMIC CHARACTER CASTING & MULTI-SPEAKER DIALOGUE DETECTION (STRICT GENDER LOCK + APP VOICE CATALOG):\n` +
        `- Determine "hasDialogue" (true/false): true if the text contains spoken dialogue between 2 or more speakers/characters (explicit labels like "Nam:", "Nữ:", "Linh:", "Tuấn:", "Ông Tư:", "Bà Tư:", "Bé Na:", pronouns/kinship like anh/em, ông/bà, chú/cháu, thầy/trò, bố/con, dialogue dashes, or quoted speech "..." / “...” with conversational context); false if it is pure single-voice prose, news, narration, or monologue.\n` +
        `- If hasDialogue is false: set "characters": [] and assign EVERY segment "characterId": "NARRATOR", "speakerRole": "NARRATOR", keeping ALL text verbatim.\n` +
        `- If hasDialogue is true:\n` +
        `  * Identify EVERY speaker/character appearing in the text (e.g., "LINH", "TUAN", "ONG_TU", "BA_TU", "BE_NA", plus "NARRATOR" if narration/scene attribution exists) and output them in the "characters" array.\n` +
        `  * STRICT GENDER LOCK (CRITICAL — NEVER SWAP GENDERS):\n` +
        `    + Male kinship/names ("Ông Tư", "Tuấn", "Anh", "Cha", "Bố", "Chú", "Thầy", "Bé Bo") MUST ALWAYS have gender="male" and speakerRole="MALE", and MUST ONLY use a voice from type=male (or boy child Puck) — NEVER Kore, Zephyr, Aoede, or Leda! Prioritize Charon/Orus for older/senior men (Ông Tư) and Puck for young men/boys (Tuấn).\n` +
        `    + Female kinship/names ("Bà Tư", "Linh", "Em", "Mẹ", "Má", "Cô", "Chị", "Dì", "Bé Bún", "Bé Na") MUST ALWAYS have gender="female" and speakerRole="FEMALE", and MUST ONLY use a voice from type=female (or girl child Kore/Zephyr) — NEVER Charon, Puck, Fenrir, or Orus! Prioritize Kore/Leda for older/senior women (Bà Tư) and Aoede/Zephyr for young women/girls (Linh).\n` +
        `  * Pick each character's voice STRICTLY from the app's ACTUAL voice catalog listed below ("appVoiceId" + exact matching "voiceName") respecting their locked gender and age:\n` +
        `${catalogPromptText}\n` +
        `  * Set "ageStylePrompt" starting explicitly with "Giọng nam giới..." for males or "Giọng nữ giới..." for females (e.g., "Giọng nam giới lớn tuổi trầm khàn, chậm rãi ấm áp", "Giọng nữ giới lớn tuổi hiền hậu từ tốn", "Giọng nam giới trẻ trung", "Giọng nữ giới trẻ trung").\n` +
        `  * Write a 10-18 word English "personaPromptEn" describing that character's fixed vocal timbre, gender, age, and personality.\n` +
        `  * In "segments", assign EVERY slice the exact matching "characterId" and "speakerRole" ("NARRATOR", "MALE", or "FEMALE"). A character MUST keep the exact same "characterId" across all of their lines.\n` +
        `- SCRIPT PREFIX CLEANUP: When a dialogue line starts with a script label such as "Linh:", "Tuấn:", "Nam:", "Nữ:", "Anh:", "Em:", "Ông Tư:", "Bà Tư:", "Người dẫn chuyện:", REMOVE ONLY that leading "Label:" prefix (and surrounding quotation marks "..." / “...” around pure dialogue) from "text" so the voice does NOT read the label aloud! Keep every spoken word and punctuation mark verbatim.\n\n`
      : `1. SINGLE-SPEAKER MODE:\n` +
        `- Multi-speaker splitting is DISABLED. Set "hasDialogue": false, "characters": [], and assign EVERY segment "characterId": "NARRATOR", "speakerRole": "NARRATOR". Preserve EVERY word and punctuation mark verbatim.\n\n`;

    const emotionSection = detectEmotion
      ? `3. SMART CHUNKING & DEEP EMOTION RULES:\n` +
        `- MERGE consecutive sentences belonging to the SAME characterId AND SAME emotion into ONE block (up to ~400-600 chars) to minimize API calls. NEVER merge lines from different characterIds.\n` +
        `- Only split within the same characterId when grammar, interjections ("ôi trời ơi", "vui quá", "hu hu", "trời ơi", "khoan đã"), or punctuation (!, ..., ?, ?!) indicate a clear emotional shift.\n` +
        `- Analyze deep emotional nuance for every turn: sweet/affectionate, joyful/cheerful, shocked/stunned, heartbroken/choked_up/sobbing, furious/angry, tender, suspicious/tense, curious, calm, neutral.\n` +
        `- Write a 10-20 word English emotional delivery direction in "stylePrompt" (ONLY emotional delivery, never switching regional accent).\n` +
        `- Set "pauseAfterMs": when transitioning between different characterIds set 280-380ms (0.28-0.38s natural conversational beat); within the same character use 140-350ms based on punctuation ("..." -> 300-400ms).\n` +
        `- Set subtle "pitchBias" (-2 to 2) and "speedFactor" (0.88 to 1.12).\n\n`
      : `3. SMART CHUNKING RULES (EMOTION MICRO-SPLITTING DISABLED):\n` +
        `- MERGE consecutive sentences belonging to the SAME characterId into ONE block (up to ~580 chars). NEVER split inside the same speaker turn for emotion changes.\n` +
        `- Use "emotion": "neutral", "pitchBias": 0, "speedFactor": 1.0, and concise natural "stylePrompt" ("Natural, clear, well-paced conversational delivery").\n` +
        `- Set "pauseAfterMs" to 280-360ms when transitioning between different characterIds, otherwise 160ms.\n\n`;

    const narratorHint = preferUserNarratorVoice
      ? `The user's currently selected standard voice for prose or NARRATOR is "${voiceLabel}" (voiceName: "${voiceId}", ${voiceType}, description: "${voiceDescription}").`
      : `Note: The user has a personal cloned voice selected in UI, which MUST be bypassed if hasDialogue is true (assign standard catalog voices from the list above to all speakers including NARRATOR so characters stay distinct). For single-speaker prose (hasDialogue = false), narrator uses "${voiceLabel}" (${voiceType}, "${customStyle}").`;

    const analysisPrompt =
      `You are an expert Vietnamese speech director, casting director, dialogue script parser, and linguistic analyzer. ` +
      `Analyze the input text (language code: "${language}") for Text-to-Speech. ${narratorHint}\n\n` +
      dialogueSection +
      `2. LOCKED VOICE & REGIONAL DIALECT RULE (MANDATORY):\n` +
      `- Base narrator region: ${voiceAnchor.regionPromptEn} (${voiceAnchor.regionLabelVi}).\n` +
      `- ${southernRule}\n` +
      `- Define "voiceLockSummary" (12-24 words in English) locking the regional accent and consistent cast.\n\n` +
      emotionSection +
      `INPUT TEXT:\n"""\n${trimmed}\n"""`;

    const response = await executeWithGeminiKeyFallback("emotion-analysis", (clients) =>
      clients.ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: [
          {
            role: "user",
            parts: [{ text: analysisPrompt }],
          },
        ],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              hasDialogue: {
                type: Type.BOOLEAN,
                description: "True if text contains multi-speaker dialogue, false for plain single-voice prose",
              },
              voiceLockSummary: {
                type: Type.STRING,
                description:
                  "Locked regional accent and cast consistency summary across segments",
              },
              characters: {
                type: Type.ARRAY,
                description: "Detected characters cast strictly from the app voice catalog (empty if hasDialogue is false)",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    characterId: {
                      type: Type.STRING,
                      description: "Uppercase ASCII identifier like NARRATOR, LINH, TUAN, ONG_TU, BA_TU",
                    },
                    displayName: {
                      type: Type.STRING,
                      description: "Human-readable name/role of character in script",
                    },
                    gender: {
                      type: Type.STRING,
                      description: "Exactly one of male, female, neutral",
                    },
                    ageGroup: {
                      type: Type.STRING,
                      description: "Exactly one of child, young_adult, adult, senior",
                    },
                    appVoiceId: {
                      type: Type.STRING,
                      description: "Exact voice id chosen from the provided app voice catalog",
                    },
                    voiceName: {
                      type: Type.STRING,
                      description: "Exact matching apiId of that chosen app voice",
                    },
                    ageStylePrompt: {
                      type: Type.STRING,
                      description: "Age and vocal timbre nuance cue",
                    },
                    personaPromptEn: {
                      type: Type.STRING,
                      description: "10-18 word English voice timbre and age persona description",
                    },
                  },
                },
              },
              segments: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    characterId: {
                      type: Type.STRING,
                      description: "Exact characterId from characters array, or NARRATOR",
                    },
                    speakerRole: {
                      type: Type.STRING,
                      description: "Exactly one of NARRATOR, MALE, FEMALE",
                    },
                    text: {
                      type: Type.STRING,
                      description: "Spoken text slice",
                    },
                    emotion: {
                      type: Type.STRING,
                      description: "Detected deep emotion label",
                    },
                    stylePrompt: {
                      type: Type.STRING,
                      description: "English emotional delivery direction only",
                    },
                    pauseAfterMs: {
                      type: Type.INTEGER,
                      description: "Natural silence pause in ms after this chunk",
                    },
                    pitchBias: {
                      type: Type.INTEGER,
                      description: "Subtle expressive pitch offset from -2 to 2",
                    },
                    speedFactor: {
                      type: Type.NUMBER,
                      description: "Subtle speaking pace multiplier from 0.88 to 1.12",
                    },
                  },
                },
              },
            },
          },
        },
      })
    );

    const rawJson = (response.text ?? "{}")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");

    const parsed = JSON.parse(rawJson) as {
      hasDialogue?: unknown;
      voiceLockSummary?: unknown;
      characters?: unknown;
      segments?: unknown;
    };

    const rawLockSummary =
      typeof parsed.voiceLockSummary === "string" && parsed.voiceLockSummary.trim()
        ? parsed.voiceLockSummary.trim().slice(0, 200)
        : voiceAnchor.personaPromptEn;
    let hasDialogue = detectDialogue && Boolean(parsed.hasDialogue);
    const effectiveRegionPrompt =
      hasDialogue && language === "vi" ? SOUTHERN_EN_DIRECTIVE : voiceAnchor.regionPromptEn;
    const voiceLockSummary = `${effectiveRegionPrompt}; ${rawLockSummary}`;

    if (!Array.isArray(parsed.segments) || parsed.segments.length === 0) {
      const fb = splitTextFallback(trimmed, {
        detectEmotion,
        detectDialogue,
        catalogVoices,
        defaultNarratorVoice: voiceId,
        defaultNarratorLabel: voiceLabel,
        preferUserNarratorVoice,
      });
      const fbResult = {
        hasDialogue: fb.hasDialogue,
        voiceLockSummary,
        characters: fb.characters,
        segments: fb.segments,
      };
      setCachedEmotionAnalysis(emotionCacheKey, fbResult);
      return fbResult;
    }

    const normalized: EmotionSegment[] = [];
    for (const item of parsed.segments) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const segText = typeof obj.text === "string" ? obj.text.trim() : "";
      if (!segText) continue;

      const speakerRole = hasDialogue ? normalizeSpeakerRole(obj.speakerRole) : "NARRATOR";
      const characterId = hasDialogue
        ? normalizeCharacterId(obj.characterId, speakerRole)
        : "NARRATOR";
      const emotion =
        detectEmotion && typeof obj.emotion === "string" && obj.emotion.trim()
          ? obj.emotion.trim().toLowerCase().slice(0, 40)
          : "neutral";
      const stylePrompt =
        detectEmotion && typeof obj.stylePrompt === "string" && obj.stylePrompt.trim()
          ? obj.stylePrompt.trim().slice(0, 200)
          : detectEmotion
            ? inferPunctuationFallbackSegment(segText, speakerRole, characterId).stylePrompt
            : "Natural, clear, well-paced conversational delivery";
      const pauseAfterMs =
        typeof obj.pauseAfterMs === "number" && Number.isFinite(obj.pauseAfterMs)
          ? Math.round(Math.min(550, Math.max(60, obj.pauseAfterMs)))
          : 180;
      const pitchBias =
        detectEmotion && typeof obj.pitchBias === "number" && Number.isFinite(obj.pitchBias)
          ? Math.round(Math.min(2, Math.max(-2, obj.pitchBias)))
          : 0;
      const speedFactor =
        detectEmotion && typeof obj.speedFactor === "number" && Number.isFinite(obj.speedFactor)
          ? Math.min(1.12, Math.max(0.88, obj.speedFactor))
          : 1.0;

      normalized.push({
        characterId,
        speakerRole,
        text: segText,
        emotion,
        stylePrompt,
        pauseAfterMs,
        pitchBias,
        speedFactor,
      });
    }

    if (normalized.length === 0) {
      const fb = splitTextFallback(trimmed, {
        detectEmotion,
        detectDialogue,
        catalogVoices,
        defaultNarratorVoice: voiceId,
        defaultNarratorLabel: voiceLabel,
        preferUserNarratorVoice,
      });
      const fbResult = {
        hasDialogue: fb.hasDialogue,
        voiceLockSummary,
        characters: fb.characters,
        segments: fb.segments,
      };
      setCachedEmotionAnalysis(emotionCacheKey, fbResult);
      return fbResult;
    }

    const distinctCharCount = new Set(normalized.map((s) => s.characterId)).size;
    const hasMultipleOrCharRoles =
      normalized.some((s) => s.speakerRole === "MALE" || s.speakerRole === "FEMALE") ||
      new Set(normalized.map((s) => s.speakerRole)).size > 1 ||
      distinctCharCount > 1;
    hasDialogue = hasDialogue && hasMultipleOrCharRoles;

    const nonWsAnalyzed = normalized
      .map((s) => s.text)
      .join("")
      .replace(/\s+/g, "").length;
    const baselineLen = hasDialogue ? Math.max(1, strippedLabelsNonWs) : nonWsOriginal;
    const lengthRatio = baselineLen > 0 ? nonWsAnalyzed / baselineLen : 1;
    const minRatio = hasDialogue ? 0.72 : 0.85;
    const maxRatio = hasDialogue ? 1.25 : 1.2;

    if (lengthRatio < minRatio || lengthRatio > maxRatio) {
      const fb = splitTextFallback(trimmed, {
        detectEmotion,
        detectDialogue,
        catalogVoices,
        defaultNarratorVoice: voiceId,
        defaultNarratorLabel: voiceLabel,
        preferUserNarratorVoice,
      });
      const fbResult = {
        hasDialogue: fb.hasDialogue,
        voiceLockSummary,
        characters: fb.characters,
        segments: fb.segments,
      };
      setCachedEmotionAnalysis(emotionCacheKey, fbResult);
      return fbResult;
    }

    const coalesced = coalesceSameEmotionSegments(normalized, trimmed, hasDialogue);
    const characters = resolveCharacterProfiles({
      rawCharacters: parsed.characters,
      segments: coalesced,
      hasDialogue,
      catalogVoices,
      defaultNarratorVoice: voiceId,
      defaultNarratorLabel: voiceLabel,
      preferUserNarratorVoice: hasDialogue ? preferUserNarratorVoice : true,
    });

    const result: EmotionAnalysisResult = {
      hasDialogue,
      voiceLockSummary,
      characters,
      segments: coalesced,
    };
    setCachedEmotionAnalysis(emotionCacheKey, result);
    return result;
  } catch (err) {
    console.warn("Emotion segmentation fallback triggered:", err);
    const fb = splitTextFallback(trimmed, {
      detectEmotion,
      detectDialogue,
      catalogVoices,
      defaultNarratorVoice: voiceId,
      defaultNarratorLabel: voiceLabel,
      preferUserNarratorVoice,
    });
    return {
      hasDialogue: fb.hasDialogue,
      voiceLockSummary: fb.hasDialogue
        ? `${
            language === "vi" ? SOUTHERN_EN_DIRECTIVE : voiceAnchor.regionPromptEn
          }; Consistent multi-speaker dialogue cast strictly locked by gender and age`
        : fallbackVoiceSummary,
      characters: fb.characters,
      segments: fb.segments,
    };
  }
}

interface TtsPartInput {
  text: string;
  style?: string;
}

async function generateBatchTtsAudio(params: {
  parts: TtsPartInput[];
  voiceName: string;
  model: "gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts";
}): Promise<string[]> {
  const ttsContents = [
    {
      role: "user",
      parts: params.parts.map((p) => {
        const speechMetadata: Record<string, string> = {};
        if (p.style) {
          speechMetadata.style = p.style;
        }
        return {
          text: p.text,
          ...(Object.keys(speechMetadata).length > 0 ? { speechMetadata } : {}),
        };
      }),
    },
  ];

  const ttsConfig = {
    responseModalities: ["AUDIO"],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: params.voiceName },
      },
    },
  };

  const primaryModel = params.model;
  const altModel: "gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts" =
    primaryModel === "gemini-3.8-flash-tts"
      ? "gemini-3.8-flash-lite-tts"
      : "gemini-3.8-flash-tts";

  const invokeTtsForModel = async (
    clients: GeminiClientBundle,
    modelToUse: "gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts"
  ): Promise<string[]> => {
    for (let retry = 0; retry < 2; retry++) {
      try {
        const response = await clients.ttsAi.models.generateContent({
          model: modelToUse,
          contents: ttsContents,
          config: ttsConfig,
        });
        const responseParts = response.candidates?.[0]?.content?.parts ?? [];
        const audioChunks = responseParts
          .map((p) => p.inlineData?.data)
          .filter((d): d is string => typeof d === "string" && d.length > 0);
        if (audioChunks.length === 0) {
          throw new Error("Không nhận được dữ liệu âm thanh từ API.");
        }
        return audioChunks;
      } catch (err: unknown) {
        const { status } = extractGeminiErrorDetails(err);
        if ((status === 500 || status === 503) && retry === 0) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        throw err;
      }
    }
    throw new Error("Không nhận được dữ liệu âm thanh từ API.");
  };

  const records = loadStoredKeyRecords();
  const primaryScope = `tts:${primaryModel}`;
  const altScope = `tts:${altModel}`;
  const primaryHasFreshKey = records.some((r) => !getKeyCooldown(r.apiKey, primaryScope));
  const altHasFreshKey = records.some((r) => !getKeyCooldown(r.apiKey, altScope));

  const modelOrder: Array<"gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts"> =
    !primaryHasFreshKey && altHasFreshKey
      ? [altModel, primaryModel]
      : [primaryModel, altModel];

  let lastQuotaError: unknown;
  for (const modelCandidate of modelOrder) {
    const scope = `tts:${modelCandidate}`;
    try {
      return await executeWithGeminiKeyFallback(
        `tts:${modelCandidate}`,
        async (clients) => {
          try {
            return await invokeTtsForModel(clients, modelCandidate);
          } catch (modelErr: unknown) {
            const { status } = extractGeminiErrorDetails(modelErr);
            if (status === 404 && modelCandidate === primaryModel) {
              return await invokeTtsForModel(clients, altModel);
            }
            throw modelErr;
          }
        },
        scope
      );
    } catch (err: unknown) {
      const rotatableReason = classifyRotatableGeminiError(err);
      if (rotatableReason === "rpm" || rotatableReason === "daily") {
        lastQuotaError = err;
        continue;
      }
      throw err;
    }
  }

  throw lastQuotaError ?? new Error("Không nhận được dữ liệu âm thanh từ API.");
}

// ============================================================================
// Public Speech, Transcription, Voice Cloning & Direct AI Live APIs
// ============================================================================

const ttsSessionCache = new Map<string, string>();
const MAX_CLIENT_TTS_CACHE = 20;

export async function generateSpeech({
  text,
  voiceId,
  speed,
  pitch,
  isSSML,
  customStyle,
  useVoiceDesign,
  voiceName,
  voiceDescription,
  voiceType,
  voiceRegion,
  language,
  autoEmotion,
  autoDialogue,
  rawSpeed,
  rawPitch,
  availableVoices,
}: TTSRequest): Promise<string> {
  if (!hasConfiguredApiKeys()) {
    throw new Error(
      "Chưa có Gemini API Key nào được lưu. Vui lòng mở Menu (☰) > Quản lý API Key để dán 1 hoặc nhiều key."
    );
  }

  const rawText = typeof text === "string" ? text : "";
  if (!rawText.trim()) {
    throw new Error("Vui lòng nhập văn bản cần chuyển đổi.");
  }
  if (rawText.length > MAX_TEXT_LENGTH) {
    throw new Error(`Văn bản vượt quá giới hạn ${MAX_TEXT_LENGTH} ký tự.`);
  }

  const enableEmotion = Boolean(autoEmotion);
  const enableDialogue = Boolean(autoDialogue);
  const resolvedLang =
    typeof language === "string" && /^[a-z]{2}$/i.test(language.trim())
      ? language.trim().toLowerCase()
      : "vi";
  const resolvedVoiceName = ALLOWED_VOICES.has(voiceId) ? voiceId : "Kore";
  const resolvedSpeed = Number.isFinite(speed) ? Math.min(4.0, Math.max(0.25, speed)) : 1.0;
  const resolvedPitch = Number.isFinite(pitch) ? Math.min(20, Math.max(-20, pitch)) : 0;
  const resolvedRawSpeed =
    typeof rawSpeed === "number" && Number.isFinite(rawSpeed)
      ? Math.min(4.0, Math.max(0.25, rawSpeed))
      : resolvedSpeed;
  const resolvedRawPitch =
    typeof rawPitch === "number" && Number.isFinite(rawPitch)
      ? Math.min(20, Math.max(-20, rawPitch))
      : resolvedPitch;
  const resolvedCustomStyle = typeof customStyle === "string" ? customStyle.trim().slice(0, 500) : "";
  const voiceLabel =
    typeof voiceName === "string" && voiceName.trim()
      ? voiceName.trim().slice(0, 80)
      : resolvedVoiceName;
  const resolvedVoiceDesc =
    typeof voiceDescription === "string" && voiceDescription.trim()
      ? voiceDescription.trim().slice(0, 200)
      : "Giọng đọc tự nhiên";
  const resolvedVoiceType =
    typeof voiceType === "string" && voiceType.trim()
      ? voiceType.trim().slice(0, 20)
      : "neutral";
  const resolvedVoiceRegion =
    typeof voiceRegion === "string" && voiceRegion.trim()
      ? voiceRegion.trim().toLowerCase().slice(0, 20)
      : undefined;

  const catalogVoices = normalizeAvailableVoices(availableVoices, resolvedLang);
  const catalogSignature = catalogVoices.map((v) => `${v.id}:${v.apiId}:${v.type}`).join(",");

  const cacheKey = JSON.stringify([
    "v7-strict-gender",
    rawText.trim(),
    resolvedVoiceName,
    resolvedVoiceType,
    Number(resolvedSpeed.toFixed(2)),
    Math.round(resolvedPitch * 10) / 10,
    resolvedRawSpeed,
    resolvedRawPitch,
    Boolean(isSSML),
    resolvedCustomStyle,
    Boolean(useVoiceDesign),
    resolvedVoiceRegion ?? "",
    resolvedLang,
    enableEmotion,
    enableDialogue,
    catalogSignature,
  ]);

  const cached = ttsSessionCache.get(cacheKey);
  if (cached) {
    ttsSessionCache.delete(cacheKey);
    ttsSessionCache.set(cacheKey, cached);
    return cached;
  }

  try {
    const voiceAnchor = resolveVoiceLockAnchor({
      voiceId: resolvedVoiceName,
      voiceLabel,
      voiceDescription: resolvedVoiceDesc,
      voiceType: resolvedVoiceType,
      voiceRegion: resolvedVoiceRegion,
      customStyle: resolvedCustomStyle,
      language: resolvedLang,
    });

    let analysis: EmotionAnalysisResult;
    if (isSSML || (!enableEmotion && !enableDialogue)) {
      const fastChunks: string[] = [];
      const trimmedFast = rawText.trim();
      if (isSSML || trimmedFast.length <= 4500) {
        fastChunks.push(isSSML ? rawText : trimmedFast);
      } else {
        const sentences = trimmedFast.split(/(?<=[.!?…\n]+)\s+/);
        let current = "";
        for (const s of sentences) {
          if (current && current.length + 1 + s.length > 4200) {
            fastChunks.push(current);
            current = s;
          } else {
            current = current ? `${current} ${s}` : s;
          }
        }
        if (current) fastChunks.push(current);
      }
      analysis = {
        hasDialogue: false,
        voiceLockSummary: `${voiceAnchor.regionPromptEn}; ${voiceAnchor.personaPromptEn}`,
        characters: [],
        segments: fastChunks.map((chunkText, idx) => ({
          characterId: "NARRATOR",
          speakerRole: "NARRATOR" as const,
          text: chunkText,
          emotion: "neutral",
          stylePrompt: "",
          pauseAfterMs: idx < fastChunks.length - 1 ? 160 : 0,
          pitchBias: 0,
          speedFactor: 1.0,
        })),
      };
    } else {
      analysis = await analyzeEmotionSegments({
        text: rawText,
        voiceId: resolvedVoiceName,
        voiceLabel,
        voiceDescription: resolvedVoiceDesc,
        voiceType: resolvedVoiceType,
        useVoiceDesign: Boolean(useVoiceDesign),
        language: resolvedLang,
        voiceAnchor,
        customStyle: resolvedCustomStyle,
        detectEmotion: enableEmotion,
        detectDialogue: enableDialogue,
        catalogVoices,
      });
    }

    const segments = analysis.segments;
    if (segments.length === 0) {
      throw new Error("Vui lòng nhập văn bản cần chuyển đổi.");
    }

    const characterProfileMap = new Map<string, CharacterVoiceProfile>();
    for (const charProfile of analysis.characters) {
      characterProfileMap.set(charProfile.characterId, charProfile);
    }

    const { firstMaleVoice, firstFemaleVoice } = getFallbackVoiceCatalogBuckets(catalogVoices);

    const resolveSegmentCharacter = (seg: EmotionSegment): CharacterVoiceProfile => {
      const matched = characterProfileMap.get(seg.characterId);
      if (matched) return matched;
      const fallbackGender: CharacterGender =
        seg.speakerRole === "MALE"
          ? "male"
          : seg.speakerRole === "FEMALE"
            ? "female"
            : "neutral";
      const fallbackCatalogVoice = analysis.hasDialogue
        ? fallbackGender === "male"
          ? firstMaleVoice
          : firstFemaleVoice
        : catalogVoices.find((v) => v.apiId === resolvedVoiceName) ?? firstFemaleVoice;
      const fallbackVoiceName = analysis.hasDialogue
        ? fallbackCatalogVoice.apiId
        : resolvedVoiceName;
      return {
        characterId: seg.characterId || seg.speakerRole,
        displayName: voiceLabel,
        gender: fallbackGender,
        ageGroup: "adult",
        appVoiceId: fallbackCatalogVoice.id,
        appVoiceName: fallbackCatalogVoice.name,
        appVoiceDescription: fallbackCatalogVoice.description,
        voiceName: fallbackVoiceName,
        ageStylePrompt: buildDefaultAgeStylePrompt(fallbackGender, "adult"),
        personaPromptEn: voiceAnchor.personaPromptEn,
        pitchBiasBase: fallbackCatalogVoice.pitchAdjust ?? 0,
      };
    };

    const MAX_PARTS_PER_BATCH = 12;
    const MAX_CHARS_PER_BATCH = 4500;
    const batches: Array<Array<{ seg: EmotionSegment; globalIndex: number }>> = [];
    let currentBatch: Array<{ seg: EmotionSegment; globalIndex: number }> = [];
    let currentBatchCharKey: string | null = null;
    let currentBatchChars = 0;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const segChar = resolveSegmentCharacter(seg);
      const segCharKey = `${segChar.characterId}::${segChar.appVoiceId}::${segChar.voiceName}`;
      const speakerChanged =
        currentBatchCharKey !== null && currentBatchCharKey !== segCharKey;

      if (
        currentBatch.length > 0 &&
        (speakerChanged ||
          currentBatch.length >= MAX_PARTS_PER_BATCH ||
          currentBatchChars + seg.text.length > MAX_CHARS_PER_BATCH)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBatchCharKey = null;
        currentBatchChars = 0;
      }
      currentBatch.push({ seg, globalIndex: i });
      currentBatchCharKey = segCharKey;
      currentBatchChars += seg.text.length;
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    const effectiveBaseSpeed = analysis.hasDialogue ? resolvedRawSpeed : resolvedSpeed;
    const effectiveBasePitch = analysis.hasDialogue ? resolvedRawPitch : resolvedPitch;
    const allowClonedVoiceDesign =
      !analysis.hasDialogue && (Boolean(useVoiceDesign) || Boolean(resolvedCustomStyle));

    const batchClipsByIndex: Array<
      Array<{
        parsed: ParsedWavPcm;
        pauseAfterMs: number;
      }>
    > = new Array(batches.length);

    const BATCH_CONCURRENCY = 3;
    let nextBatchCursor = 0;

    const runBatchWorker = async (): Promise<void> => {
      while (true) {
        const bIdx = nextBatchCursor++;
        if (bIdx >= batches.length) return;

        const batch = batches[bIdx];
        const batchChar = resolveSegmentCharacter(batch[0].seg);
        let batchVoiceName =
          analysis.hasDialogue && ALLOWED_VOICES.has(batchChar.voiceName)
            ? batchChar.voiceName
            : resolvedVoiceName;
        if (analysis.hasDialogue) {
          if (batchChar.gender === "male" && !MALE_GEMINI_VOICES.has(batchVoiceName)) {
            batchVoiceName = firstMaleVoice.apiId;
          } else if (
            batchChar.gender === "female" &&
            !FEMALE_GEMINI_VOICES.has(batchVoiceName)
          ) {
            batchVoiceName = firstFemaleVoice.apiId;
          }
        }

        const batchModel: "gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts" =
          allowClonedVoiceDesign
            ? "gemini-3.8-flash-tts"
            : "gemini-3.8-flash-lite-tts";

        const batchParts: TtsPartInput[] = batch.map(({ seg, globalIndex }) => {
          const charProfile = resolveSegmentCharacter(seg);
          const segSpeed = isSSML
            ? 1.0
            : Math.min(4.0, Math.max(0.25, effectiveBaseSpeed * seg.speedFactor));
          const segPitch = isSSML
            ? 0
            : Math.min(
                20,
                Math.max(
                  -20,
                  effectiveBasePitch +
                    (analysis.hasDialogue ? charProfile.pitchBiasBase : 0) +
                    seg.pitchBias
                )
              );
          const speedPitchStyle = isSSML
            ? undefined
            : buildSpeechStyle(segSpeed, segPitch);

          const sameSpeakerPrevLines = segments
            .slice(0, globalIndex)
            .filter((s) => s.characterId === seg.characterId)
            .slice(-2)
            .map((s) => s.text)
            .join(" ")
            .slice(-110)
            .trim();

          const continuityPrompt = sameSpeakerPrevLines
            ? `Continuity for character "${charProfile.displayName}" from earlier lines ("${sameSpeakerPrevLines}"): keep identical voice timbre, gender, age, and Southern Vietnamese accent`
            : "";

          const regionEnDirective =
            analysis.hasDialogue && resolvedLang === "vi"
              ? SOUTHERN_EN_DIRECTIVE
              : voiceAnchor.regionPromptEn;

          let roleDirectiveVi = voiceAnchor.regionLabelVi;
          let rolePersonaDesc = analysis.voiceLockSummary.slice(0, 180);

          if (analysis.hasDialogue) {
            const genderPrefixVi =
              charProfile.gender === "male"
                ? "Giọng nam giới"
                : charProfile.gender === "female"
                  ? "Giọng nữ giới"
                  : "Giọng người dẫn chuyện";
            const genderEnLock =
              charProfile.gender === "male"
                ? "STRICTLY MALE VOICE ONLY"
                : charProfile.gender === "female"
                  ? "STRICTLY FEMALE VOICE ONLY"
                  : "storyteller narrator voice";
            const ageLabelVi =
              charProfile.ageGroup === "child"
                ? "nhỏ tuổi"
                : charProfile.ageGroup === "senior"
                  ? "lớn tuổi"
                  : charProfile.ageGroup === "adult"
                    ? "trưởng thành"
                    : "trẻ trung";

            roleDirectiveVi =
              resolvedLang === "vi"
                ? `${genderPrefixVi} (${ageLabelVi}) cho nhân vật ${charProfile.displayName} (mẫu "${charProfile.appVoiceName}", ${charProfile.ageStylePrompt}), tiếng Việt miền Nam chuẩn Sài Gòn mềm mại, giữ nguyên giới tính và âm sắc cố định xuyên suốt hội thoại`
                : `${genderEnLock} for character ${charProfile.displayName} (${charProfile.ageGroup}, preset ${charProfile.appVoiceName}, ${charProfile.ageStylePrompt})`;
            rolePersonaDesc = `${genderEnLock}. Fixed character "${charProfile.displayName}" (${charProfile.gender}, ${charProfile.ageGroup}, ${charProfile.ageStylePrompt}): ${charProfile.personaPromptEn}`;
          }

          const applyCustomStyle = allowClonedVoiceDesign && Boolean(resolvedCustomStyle);
          const includeRoleDirectiveVi =
            !applyCustomStyle || !resolvedCustomStyle.includes(roleDirectiveVi);

          const lockedPrefix = [
            includeRoleDirectiveVi ? roleDirectiveVi : "",
            analysis.hasDialogue ? regionEnDirective : "",
            rolePersonaDesc,
            applyCustomStyle ? resolvedCustomStyle.slice(0, 420) : "",
            continuityPrompt,
          ]
            .filter(Boolean)
            .join(". ");

          const combinedStyle = isSSML
            ? resolvedCustomStyle || undefined
            : [lockedPrefix, seg.stylePrompt, speedPitchStyle]
                .filter(Boolean)
                .join(". ");

          return {
            text: seg.text,
            style: combinedStyle,
          };
        });

        const audioChunks = await generateBatchTtsAudio({
          parts: batchParts,
          voiceName: batchVoiceName,
          model: batchModel,
        });

        const lastSegInBatch = batch[batch.length - 1].seg;
        const nextBatchFirstSeg =
          bIdx < batches.length - 1 ? batches[bIdx + 1][0]?.seg : undefined;
        const switchesSpeakerAtBatchEnd = Boolean(
          nextBatchFirstSeg &&
            (nextBatchFirstSeg.characterId !== lastSegInBatch.characterId ||
              nextBatchFirstSeg.speakerRole !== lastSegInBatch.speakerRole)
        );
        const batchEndPauseMs = switchesSpeakerAtBatchEnd
          ? Math.min(390, Math.max(260, lastSegInBatch.pauseAfterMs || 320))
          : lastSegInBatch.pauseAfterMs;

        batchClipsByIndex[bIdx] = audioChunks.map((chunk, cIdx) => {
          const isLastChunkInBatch = cIdx === audioChunks.length - 1;
          return {
            parsed: extractWavPcm(chunk),
            pauseAfterMs: isLastChunkInBatch ? batchEndPauseMs : 80,
          };
        });
      }
    };

    const workerCount = Math.min(BATCH_CONCURRENCY, batches.length);
    await Promise.all(Array.from({ length: workerCount }, () => runBatchWorker()));

    const synthesizedClips = batchClipsByIndex.flat();
    if (synthesizedClips.length === 0) {
      throw new Error("Không nhận được dữ liệu âm thanh từ API.");
    }

    const firstMeta = synthesizedClips[0].parsed;
    const mergedAudioBase64 = mergePcmSegmentsToWav(
      synthesizedClips.map((c) => ({
        pcm: c.parsed.pcm,
        pauseAfterMs: c.pauseAfterMs,
      })),
      firstMeta.sampleRate,
      firstMeta.numChannels,
      firstMeta.bitsPerSample
    );

    if (ttsSessionCache.size >= MAX_CLIENT_TTS_CACHE) {
      const oldestKey = ttsSessionCache.keys().next().value;
      if (oldestKey) ttsSessionCache.delete(oldestKey);
    }
    ttsSessionCache.set(cacheKey, mergedAudioBase64);

    return mergedAudioBase64;
  } catch (error: unknown) {
    throw new Error(
      formatClientGeminiError(error, "Không thể tạo giọng nói từ Gemini API.")
    );
  }
}

export async function transcribeSpeech({
  audioBase64,
  mimeType,
  language,
}: TranscribeRequest): Promise<string> {
  if (!hasConfiguredApiKeys()) {
    throw new Error(
      "Chưa có Gemini API Key nào được lưu. Vui lòng mở Menu (☰) > Quản lý API Key để dán 1 hoặc nhiều key."
    );
  }

  if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
    throw new Error("Không tìm thấy dữ liệu âm thanh để nhận diện.");
  }
  if (audioBase64.length > MAX_AUDIO_BASE64_LENGTH) {
    throw new Error("Đoạn ghi âm quá lớn. Vui lòng thu ngắn hơn.");
  }

  const normalizedMime = normalizeAudioMimeType(mimeType);
  const langCode = /^[a-z]{2}$/.test(language) ? language : "vi";
  const audioPart = {
    inlineData: {
      mimeType: normalizedMime,
      data: audioBase64,
    },
  };
  const promptText = `Transcribe this spoken audio accurately (expected language code: ${langCode}). Return only the transcribed text with proper punctuation and capitalization, without commentary or timestamps.`;
  const contents = [
    {
      role: "user",
      parts: [audioPart, { text: promptText }],
    },
  ];

  try {
    const response = await executeWithGeminiKeyFallback("transcribe", async (clients) => {
      try {
        return await clients.ttsAi.models.generateContent({
          model: "gemini-3.5-transcribe",
          contents,
        });
      } catch (primaryError: unknown) {
        const { status } = extractGeminiErrorDetails(primaryError);
        if (status === 404) {
          return await clients.ai.models.generateContent({
            model: "gemini-4-hydrogen",
            contents,
          });
        }
        throw primaryError;
      }
    });

    return (response.text ?? "").trim();
  } catch (error: unknown) {
    throw new Error(
      formatClientGeminiError(error, "Không thể nhận diện giọng nói từ Gemini API.")
    );
  }
}

export async function cloneVoiceProfile({
  audioBase64,
  mimeType,
  profileName,
}: CloneVoiceRequest): Promise<CloneVoiceResponse> {
  if (!hasConfiguredApiKeys()) {
    throw new Error(
      "Chưa có Gemini API Key nào được lưu. Vui lòng mở Menu (☰) > Quản lý API Key để dán 1 hoặc nhiều key."
    );
  }

  if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
    throw new Error("Vui lòng thu âm hoặc tải lên mẫu giọng nói của bạn.");
  }
  if (audioBase64.length > MAX_AUDIO_BASE64_LENGTH) {
    throw new Error("Mẫu giọng nói quá lớn. Vui lòng thu ngắn dưới 60 giây.");
  }

  const normalizedMime = normalizeAudioMimeType(mimeType);
  const cleanProfileName =
    typeof profileName === "string" && profileName.trim()
      ? profileName.trim().slice(0, 60)
      : "Giọng của tôi";

  const audioPart = {
    inlineData: {
      mimeType: normalizedMime,
      data: audioBase64,
    },
  };

  const analysisPrompt =
    `Analyze the speaker's voice in this audio sample for Voice Design cloning (profile name: "${cleanProfileName}"). ` +
    `1. REGIONAL DIALECT DETECTION (CRITICAL FOR VIETNAMESE): Listen carefully to phonetic markers, tone contours, and vocabulary. ` +
    `Identify "region" as one of: "southern" (Southern Vietnamese / Saigon / Mekong Delta — soft melodic merged hoi/nga dipping-rising tone, gentle relaxed v/d/gi/r consonants, open warm vowels, southern rhythm/particles), ` +
    `"northern" (Northern Vietnamese / Hanoi — sharp glottalized nga tone, distinct crisp s/x and z-like d/gi/r), ` +
    `"central" (Central Vietnamese / Hue / Da Nang), or "other" (non-Vietnamese). Prioritize catching Southern Vietnamese accurately whenever soft Southern tone contours are present. ` +
    `2. VOICE TRAITS: Carefully evaluate gender, approximate age range, vocal pitch register, resonance/timbre (bright, warm, husky, nasal, crisp, deep, soft), speaking cadence, articulation, and emotional tone. ` +
    `3. BASE VOICE SELECTION: Choose the single closest prebuilt base voice from: ` +
    `Zephyr (warm bright gentle female/youthful — preferred for Southern female), Puck (energetic bright mid-range male — preferred for Southern male), ` +
    `Kore (clear balanced female), Charon (deep authoritative male), Fenrir (warm expressive resonant male). ` +
    `4. Return JSON with: region ("southern"|"northern"|"central"|"other"), baseVoice (one of the 5 names), ` +
    `stylePrompt (detailed 22-40 word English acoustic description for speechMetadata.style explicitly naming the regional accent if Vietnamese plus pitch, timbre, warmth, cadence, and articulation), ` +
    `summaryVi (concise Vietnamese summary under 22 words explicitly stating the regional dialect + voice traits), ` +
    `pitchOffset (integer -5 to 5), speakingRate (number 0.85 to 1.2), and sampleTranscript (exact transcript of what was spoken).`;

  try {
    const response = await executeWithGeminiKeyFallback("clone-voice", (clients) =>
      clients.ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: [
          {
            role: "user",
            parts: [audioPart, { text: analysisPrompt }],
          },
        ],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              region: {
                type: Type.STRING,
                description: "Detected dialect region: southern, northern, central, or other",
              },
              baseVoice: {
                type: Type.STRING,
                description: "One of Kore, Zephyr, Charon, Puck, Fenrir",
              },
              stylePrompt: {
                type: Type.STRING,
                description: "English voice design style description including regional Vietnamese accent",
              },
              summaryVi: {
                type: Type.STRING,
                description: "Concise Vietnamese summary including dialect region and voice characteristics",
              },
              pitchOffset: {
                type: Type.INTEGER,
                description: "Suggested pitch adjustment from -5 to 5",
              },
              speakingRate: {
                type: Type.NUMBER,
                description: "Suggested speaking speed from 0.85 to 1.2",
              },
              sampleTranscript: {
                type: Type.STRING,
                description: "Accurate transcription of the spoken audio sample",
              },
            },
          },
        },
      })
    );

    const rawJson = (response.text ?? "{}")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      parsed = {};
    }

    const rawRegion = typeof parsed.region === "string" ? parsed.region.trim().toLowerCase() : "";
    const rawStyle = typeof parsed.stylePrompt === "string" ? parsed.stylePrompt.trim() : "";
    const rawSummary = typeof parsed.summaryVi === "string" ? parsed.summaryVi.trim() : "";
    const sampleTranscript =
      typeof parsed.sampleTranscript === "string" ? parsed.sampleTranscript.trim() : "";

    const hintText = `${cleanProfileName} ${rawSummary} ${sampleTranscript}`.toLowerCase();
    let region: "southern" | "northern" | "central" | "other" = "southern";
    if (
      rawRegion === "southern" ||
      rawRegion === "northern" ||
      rawRegion === "central" ||
      rawRegion === "other"
    ) {
      region = rawRegion;
    } else if (/sài gòn|miền nam|nam bộ|tây nam bộ|southern|saigon/.test(hintText)) {
      region = "southern";
    } else if (/huế|đà nẵng|miền trung|central/.test(hintText)) {
      region = "central";
    } else if (/hà nội|miền bắc|northern|hanoi/.test(hintText)) {
      region = "northern";
    }

    const rawBaseVoice = typeof parsed.baseVoice === "string" ? parsed.baseVoice.trim() : "";
    let baseVoice = ALLOWED_VOICES.has(rawBaseVoice) ? rawBaseVoice : "Zephyr";
    if (region === "southern") {
      if (baseVoice === "Kore") baseVoice = "Zephyr";
      if (baseVoice === "Charon") baseVoice = "Puck";
    }

    const regionPrefix =
      region === "southern"
        ? `${SOUTHERN_VI_DIRECTIVE}. `
        : region === "central"
          ? "Sử dụng chuẩn ngữ âm tiếng Việt miền Trung nhẹ nhàng, giữ nguyên âm sắc mẫu gốc. Strictly Central Vietnamese accent. "
          : region === "northern"
            ? "Sử dụng chuẩn ngữ âm tiếng Việt miền Bắc (Hà Nội), giữ nguyên âm sắc mẫu gốc. Strictly Northern Vietnamese Hanoi accent. "
            : "";

    const baseStyleDesc = rawStyle
      ? rawStyle.slice(0, 290)
      : "Southern Vietnamese conversational voice, soft articulation, balanced melodic cadence";
    const stylePrompt = `${regionPrefix}${baseStyleDesc}`.slice(0, 500);

    const defaultSummary =
      region === "southern"
        ? "Giọng miền Nam tự nhiên, phát âm mềm mại và ấm áp"
        : region === "central"
          ? "Giọng miền Trung nhẹ nhàng, truyền cảm"
          : "Giọng miền Bắc rõ ràng, tự nhiên";
    let summaryVi = rawSummary ? rawSummary.slice(0, 180) : defaultSummary;
    if (region === "southern" && !/miền nam|sài gòn|nam bộ/i.test(summaryVi)) {
      summaryVi = `Giọng miền Nam · ${summaryVi}`.slice(0, 180);
    }

    const pitchOffset =
      typeof parsed.pitchOffset === "number" && Number.isFinite(parsed.pitchOffset)
        ? Math.round(Math.min(5, Math.max(-5, parsed.pitchOffset)))
        : 0;
    const speakingRate =
      typeof parsed.speakingRate === "number" && Number.isFinite(parsed.speakingRate)
        ? Number(Math.min(1.25, Math.max(0.8, parsed.speakingRate)).toFixed(2))
        : 1.0;

    return {
      baseVoice,
      region,
      stylePrompt,
      summaryVi,
      pitchOffset,
      speakingRate,
      sampleTranscript,
    };
  } catch (error: unknown) {
    throw new Error(
      formatClientGeminiError(error, "Không thể phân tích và sao chép giọng nói từ Gemini API.")
    );
  }
}

export async function startDirectLiveSession(params: {
  voiceId: string;
  callbacks: DirectLiveCallbacks;
}): Promise<DirectLiveSessionHandle> {
  const { voiceId, callbacks } = params;
  const initialRecords = loadStoredKeyRecords();
  if (initialRecords.length === 0) {
    throw new Error(
      "Chưa có Gemini API Key nào được lưu. Vui lòng mở Menu (☰) > Quản lý API Key để dán 1 hoặc nhiều key."
    );
  }

  const voiceName = ALLOWED_VOICES.has(voiceId) ? voiceId : "Zephyr";
  type LiveSessionInstance = Awaited<ReturnType<GeminiClientBundle["liveAi"]["live"]["connect"]>>;

  let clientClosed = false;
  let initialReadySent = false;
  let activeSession: LiveSessionInstance | null = null;
  const triedKeyIds = new Set<string>();

  const closeActiveSession = () => {
    try {
      activeSession?.close();
    } catch {
      // Ignore close error
    }
    activeSession = null;
  };

  const connectWithFallback = async (): Promise<void> => {
    const records = loadStoredKeyRecords();
    const candidateOrder = getCandidateKeyOrder(records, {
      allowCooledFallback: true,
      scope: "live",
    }).filter((idx) => !triedKeyIds.has(records[idx].id));

    let lastError: unknown;

    for (let i = 0; i < candidateOrder.length; i++) {
      if (clientClosed) return;

      const keyIndex = candidateOrder[i];
      const record = records[keyIndex];
      triedKeyIds.add(record.id);
      const clients = getGeminiClientBundle(record.apiKey);

      let connected = false;
      let rotatedMidSession = false;

      try {
        const liveSession = await clients.liveAi.live.connect({
          model: "gemini-4-live",
          config: {
            responseModalities: [Modality.AUDIO],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
            systemInstruction:
              "Bạn là trợ lý giọng nói AI Live thông minh, thân thiện của ứng dụng Chuyển Văn Bản Thành Giọng Nói. Hãy trò chuyện rảnh tay tự nhiên, ngắn gọn, rõ ràng bằng tiếng Việt hoặc ngôn ngữ người dùng đang nói. Bạn có thể giải đáp nhanh câu hỏi, gợi ý ý tưởng, hoặc đọc thử một đoạn kịch bản review phim, kể chuyện, tin tức khi được yêu cầu.",
          },
          callbacks: {
            onopen: () => {
              // Emitted once setup resolves below
            },
            onmessage: (message: LiveServerMessage) => {
              if (clientClosed || rotatedMidSession) return;
              const content = message.serverContent;

              if (content?.inputTranscription?.text) {
                callbacks.onInputTranscript(content.inputTranscription.text);
              }
              if (content?.outputTranscription?.text) {
                callbacks.onOutputTranscript(content.outputTranscription.text);
              }
              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  callbacks.onAudio(part.inlineData.data);
                }
              }
              if (content?.interrupted) {
                callbacks.onInterrupted();
              }
              if (content?.turnComplete) {
                callbacks.onTurnComplete();
              }
            },
            onerror: (err: unknown) => {
              if (!connected || clientClosed || rotatedMidSession) return;
              const reason = classifyRotatableGeminiError(err);
              if (reason && triedKeyIds.size < records.length) {
                rotatedMidSession = true;
                markGeminiKeyUnavailable(records, keyIndex, reason, "live");
                closeActiveSession();
                void connectWithFallback();
                return;
              }
              callbacks.onError(
                formatClientGeminiError(err, "Kết nối AI Live gặp sự cố.")
              );
            },
            onclose: (event?: { code?: number; reason?: string }) => {
              if (!connected || clientClosed || rotatedMidSession) return;
              const closeErr = event?.reason
                ? { status: event.code === 1008 ? 403 : undefined, message: event.reason }
                : undefined;
              const reason = closeErr ? classifyRotatableGeminiError(closeErr) : null;
              if (reason && triedKeyIds.size < records.length) {
                rotatedMidSession = true;
                markGeminiKeyUnavailable(records, keyIndex, reason, "live");
                closeActiveSession();
                void connectWithFallback();
                return;
              }
              callbacks.onClose();
            },
          },
        });

        if (clientClosed) {
          liveSession.close();
          return;
        }

        connected = true;
        markGeminiKeyHealthy(records, keyIndex, "live");
        activeSession = liveSession;
        if (!initialReadySent) {
          initialReadySent = true;
          callbacks.onReady();
        }
        return;
      } catch (err: unknown) {
        lastError = err;
        const rotatableReason = classifyRotatableGeminiError(err);
        if (rotatableReason) {
          markGeminiKeyUnavailable(records, keyIndex, rotatableReason, "live");
          continue;
        }
        break;
      }
    }

    if (!clientClosed) {
      callbacks.onError(
        formatClientGeminiError(lastError, "Không thể kết nối với AI Live.")
      );
    }
  };

  void connectWithFallback();

  return {
    sendAudio: (base64Pcm16k: string) => {
      if (!activeSession || clientClosed || !base64Pcm16k) return;
      try {
        activeSession.sendRealtimeInput({
          audio: {
            data: base64Pcm16k,
            mimeType: "audio/pcm;rate=16000",
          },
        });
      } catch {
        // Ignore send race on close/rotation
      }
    },
    close: () => {
      clientClosed = true;
      closeActiveSession();
    },
  };
}
