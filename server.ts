import http from "http";
import type { IncomingMessage } from "http";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import type { Request, Response } from "express";
import { GoogleGenAI, Modality, Type } from "@google/genai";
import type { LiveServerMessage } from "@google/genai";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
const MAX_LIVE_AUDIO_CHUNK_BASE64 = 200_000;

const GEMINI_KEY_ENV_NAMES = [
  "GEMINI_API_KEY",
  "GEMINI_API_KEY_1",
  "GEMINI_API_KEY_2",
  "GEMINI_API_KEY_3",
  "GEMINI_API_KEY_4",
  "GEMINI_API_KEY_5",
  "GEMINI_API_KEY_6",
  "GEMINI_API_KEY_7",
  "GEMINI_API_KEY_8",
  "GEMINI_API_KEY_9",
  "GEMINI_API_KEY_10",
] as const;

interface ConfiguredGeminiKey {
  envName: string;
  apiKey: string;
}

interface GeminiClientBundle {
  ai: GoogleGenAI;
  ttsAi: GoogleGenAI;
  liveAi: GoogleGenAI;
}

type KeyCooldownReason = "rpm" | "daily" | "invalid";

interface KeyCooldownEntry {
  until: number;
  reason: KeyCooldownReason;
}

const KEY_COOLDOWN_MS: Record<KeyCooldownReason, number> = {
  rpm: 60 * 1000,
  daily: 15 * 60 * 1000,
  invalid: 10 * 60 * 1000,
};

let activeGeminiKeyIndex = 0;
const geminiKeyCooldowns = new Map<string, KeyCooldownEntry>();
const geminiClientCache = new Map<string, GeminiClientBundle>();

function sanitizeEnvApiKey(rawValue: string | undefined): string | null {
  if (typeof rawValue !== "string") return null;
  let cleaned = rawValue.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned || cleaned.length < 12 || /\s/.test(cleaned)) {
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

function getConfiguredGeminiKeys(): ConfiguredGeminiKey[] {
  const keys: ConfiguredGeminiKey[] = [];
  const seen = new Set<string>();

  for (const envName of GEMINI_KEY_ENV_NAMES) {
    const apiKey = sanitizeEnvApiKey(process.env[envName]);
    if (!apiKey || seen.has(apiKey)) continue;
    seen.add(apiKey);
    keys.push({ envName, apiKey });
  }

  return keys;
}

function getGeminiClientBundle(apiKey: string): GeminiClientBundle {
  const existing = geminiClientCache.get(apiKey);
  if (existing) return existing;

  const httpOptions = {
    headers: {
      "User-Agent": "aistudio-build",
    },
  };

  const bundle: GeminiClientBundle = {
    // General tasks & multimodal analysis
    ai: new GoogleGenAI({
      apiKey,
      httpOptions,
    }),
    // Dedicated v1beta client for Gemini 3.8 TTS & Gemini 3.5 Transcribe
    ttsAi: new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions,
    }),
    // Dedicated v1beta client for Gemini Live API
    liveAi: new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions,
    }),
  };

  if (geminiClientCache.size >= 20) {
    const oldestKey = geminiClientCache.keys().next().value;
    if (oldestKey) geminiClientCache.delete(oldestKey);
  }
  geminiClientCache.set(apiKey, bundle);
  return bundle;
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

function getCooldownKey(apiKey: string, scope = "global"): string {
  return `${apiKey}::${scope}`;
}

function getKeyCooldown(apiKey: string, scope = "global"): KeyCooldownEntry | undefined {
  const now = Date.now();
  const invalidKey = getCooldownKey(apiKey, "invalid");
  const invalidEntry = geminiKeyCooldowns.get(invalidKey);
  if (invalidEntry) {
    if (invalidEntry.until > now) return invalidEntry;
    geminiKeyCooldowns.delete(invalidKey);
  }

  const scopedKey = getCooldownKey(apiKey, scope);
  const scopedEntry = geminiKeyCooldowns.get(scopedKey);
  if (scopedEntry) {
    if (scopedEntry.until > now) return scopedEntry;
    geminiKeyCooldowns.delete(scopedKey);
  }

  return undefined;
}

function markGeminiKeyUnavailable(
  keys: ConfiguredGeminiKey[],
  failedIndex: number,
  reason: KeyCooldownReason,
  scope = "global"
): void {
  const entry = keys[failedIndex];
  if (!entry) return;

  const targetKey =
    reason === "invalid"
      ? getCooldownKey(entry.apiKey, "invalid")
      : getCooldownKey(entry.apiKey, scope);

  geminiKeyCooldowns.set(targetKey, {
    until: Date.now() + KEY_COOLDOWN_MS[reason],
    reason,
  });

  if (keys.length > 1 && activeGeminiKeyIndex === failedIndex) {
    activeGeminiKeyIndex = (failedIndex + 1) % keys.length;
  }
}

function markGeminiKeyHealthy(
  keys: ConfiguredGeminiKey[],
  index: number,
  scope = "global"
): void {
  const entry = keys[index];
  if (!entry) return;
  geminiKeyCooldowns.delete(getCooldownKey(entry.apiKey, "invalid"));
  geminiKeyCooldowns.delete(getCooldownKey(entry.apiKey, scope));
  activeGeminiKeyIndex = index;
}

function getCandidateKeyOrder(
  keys: ConfiguredGeminiKey[],
  options?: { allowCooledFallback?: boolean; scope?: string }
): number[] {
  if (keys.length === 0) return [];
  const scope = options?.scope ?? "global";
  const startIdx = ((activeGeminiKeyIndex % keys.length) + keys.length) % keys.length;

  const circular: number[] = [];
  for (let offset = 0; offset < keys.length; offset++) {
    circular.push((startIdx + offset) % keys.length);
  }

  const fresh: number[] = [];
  const rpmCooled: number[] = [];
  const otherCooled: number[] = [];

  for (const idx of circular) {
    const cooldown = getKeyCooldown(keys[idx].apiKey, scope);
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

  // All keys are currently in cooldown: probe all keys once so recovery is automatic if quota resets
  return [
    ...rpmCooled,
    ...otherCooled.sort((a, b) => {
      const ca = getKeyCooldown(keys[a].apiKey, scope)?.until ?? 0;
      const cb = getKeyCooldown(keys[b].apiKey, scope)?.until ?? 0;
      return ca - cb;
    }),
  ];
}

async function executeWithGeminiKeyFallback<T>(
  operationName: string,
  task: (clients: GeminiClientBundle, keyMeta: ConfiguredGeminiKey, keyIndex: number) => Promise<T>,
  scope = operationName
): Promise<T> {
  const keys = getConfiguredGeminiKeys();
  if (keys.length === 0) {
    throw new Error("GEMINI_API_KEY environment variable is not configured on the server.");
  }

  const candidates = getCandidateKeyOrder(keys, { allowCooledFallback: true, scope });
  let lastError: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const keyIndex = candidates[i];
    const keyMeta = keys[keyIndex];

    // If another concurrent worker just cooled down this key, skip straight to uncooled remaining keys
    const liveCooldown = getKeyCooldown(keyMeta.apiKey, scope);
    const hasRemainingUncooled = candidates
      .slice(i + 1)
      .some((remIdx) => !getKeyCooldown(keys[remIdx].apiKey, scope));
    if (liveCooldown && hasRemainingUncooled) {
      continue;
    }

    const clients = getGeminiClientBundle(keyMeta.apiKey);

    try {
      const result = await task(clients, keyMeta, keyIndex);
      markGeminiKeyHealthy(keys, keyIndex, scope);
      return result;
    } catch (err: unknown) {
      lastError = err;
      const rotatableReason = classifyRotatableGeminiError(err);
      if (rotatableReason) {
        markGeminiKeyUnavailable(keys, keyIndex, rotatableReason, scope);
        const nextIdx = i < candidates.length - 1 ? candidates[i + 1] : undefined;
        console.warn(
          `[GeminiKeyFallback:${operationName}] ${keyMeta.envName} failed (${rotatableReason})${
            nextIdx !== undefined
              ? `, switching to ${keys[nextIdx].envName}`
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

interface AppVoiceOption {
  id: string;
  apiId: string;
  name: string;
  description: string;
  type: "female" | "male" | "child";
  pitchAdjust?: number;
}

interface TTSRequestBody {
  text?: unknown;
  voiceId?: unknown;
  speed?: unknown;
  pitch?: unknown;
  rawSpeed?: unknown;
  rawPitch?: unknown;
  isSSML?: unknown;
  customStyle?: unknown;
  useVoiceDesign?: unknown;
  voiceName?: unknown;
  voiceDescription?: unknown;
  voiceType?: unknown;
  voiceRegion?: unknown;
  language?: unknown;
  autoEmotion?: unknown;
  autoDialogue?: unknown;
  availableVoices?: unknown;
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

const DEFAULT_VI_VOICES: AppVoiceOption[] = [
  // GIỌNG NỮ (15 giọng)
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
  // GIỌNG NAM (15 giọng)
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
  // GIỌNG TRẺ EM (10 giọng)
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

function getDefaultVoicesForLanguage(language: string): AppVoiceOption[] {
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

function normalizeAvailableVoices(rawVoices: unknown, language: string): AppVoiceOption[] {
  const normalized: AppVoiceOption[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(rawVoices)) {
    for (const item of rawVoices) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 40) : "";
      const apiId = typeof obj.apiId === "string" ? obj.apiId.trim() : "";
      const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 80) : "";
      const description =
        typeof obj.description === "string" ? obj.description.trim().slice(0, 160) : "";
      const rawType = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";

      if (
        !id ||
        seenIds.has(id) ||
        !ALLOWED_VOICES.has(apiId) ||
        (rawType !== "female" && rawType !== "male" && rawType !== "child")
      ) {
        continue;
      }

      const pitchAdjust =
        typeof obj.pitchAdjust === "number" && Number.isFinite(obj.pitchAdjust)
          ? Math.min(20, Math.max(-20, obj.pitchAdjust))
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

function formatCatalogForPrompt(catalogVoices: AppVoiceOption[]): string {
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

  // For cloned voices ("special") without an explicit Northern/Central tag,
  // avoid forcing Northern Hanoi over the cloned sample and lock to Southern Vietnamese.
  if (voiceType === "special") {
    return {
      regionLabelVi: SOUTHERN_VI_DIRECTIVE,
      regionPromptEn: SOUTHERN_EN_DIRECTIVE,
      personaPromptEn: `${voiceLabel} (${roleDesc})`,
    };
  }

  // Deterministic regional lock for Vietnamese voices without an explicit region label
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

interface ParsedWavPcm {
  pcm: Buffer;
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
}

function extractWavPcm(audioBase64: string): ParsedWavPcm {
  const buf = Buffer.from(audioBase64, "base64");
  let sampleRate = 24000;
  let numChannels = 1;
  let bitsPerSample = 16;

  const isRiffWave =
    buf.length >= 44 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WAVE";

  if (!isRiffWave) {
    return { pcm: buf, sampleRate, numChannels, bitsPerSample };
  }

  let offset = 12;
  let dataChunk: Buffer | null = null;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;
    const chunkDataEnd = Math.min(buf.length, chunkDataStart + chunkSize);

    if (chunkId === "fmt " && chunkSize >= 16 && chunkDataStart + 16 <= buf.length) {
      numChannels = buf.readUInt16LE(chunkDataStart + 2) || 1;
      sampleRate = buf.readUInt32LE(chunkDataStart + 4) || 24000;
      bitsPerSample = buf.readUInt16LE(chunkDataStart + 14) || 16;
    } else if (chunkId === "data") {
      dataChunk = buf.subarray(chunkDataStart, chunkDataEnd);
    }

    offset = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  return {
    pcm: dataChunk ?? buf.subarray(44),
    sampleRate,
    numChannels,
    bitsPerSample,
  };
}

function mergePcmSegmentsToWav(
  clips: Array<{ pcm: Buffer; pauseAfterMs: number }>,
  sampleRate = 24000,
  numChannels = 1,
  bitsPerSample = 16
): string {
  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;

  const parts: Buffer[] = [];
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    if (clip.pcm.length > 0) {
      parts.push(clip.pcm);
    }
    if (i < clips.length - 1 && clip.pauseAfterMs > 0) {
      const silenceSamples = Math.round((sampleRate * clip.pauseAfterMs) / 1000);
      const silenceBytes = silenceSamples * blockAlign;
      if (silenceBytes > 0) {
        parts.push(Buffer.alloc(silenceBytes));
      }
    }
  }

  const pcmTotal = Buffer.concat(parts);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmTotal.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmTotal.length, 40);

  return Buffer.concat([header, pcmTotal]).toString("base64");
}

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

  // Single uniform emotion & speaker fast path: collapse into 1 call / 1 block when reasonable length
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

  // Smart Chunking: merge consecutive segments that belong to the SAME characterId, speakerRole AND SAME emotion
  // up to ~400-600 characters per block to minimize API calls while keeping dialogue turns crisp.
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

  // Ensure natural conversational pause (0.26s - 0.39s) whenever speaker/character transitions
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

  // Check female titles BEFORE unaccented "ba" (father) to guarantee "bà" is never confused with "ba"
  if (VI_FEMALE_TITLE_TOKENS.has(first)) return "female";
  if (VI_MALE_TITLE_TOKENS.has(first)) return "male";

  if (VI_FEMALE_GIVEN_NAMES.has(first)) return "female";
  if (VI_MALE_GIVEN_NAMES.has(first)) return "male";

  // ASCII fallback for normalized IDs like ONG_TU, BA_TU, CHU_SAU, CO_BA
  const asciiId = normalizeCharacterId(rawHint, "");
  if (/^(?:ONG|CU_ONG|ANH|BO|CHA|CHU|THAY|CAU|LAO|BE_BO|BE_TEO|BE_SOC|BE_GAU|BE_BI|MALE|NAM)(?:_|$)/.test(asciiId)) {
    return "male";
  }
  if (/^(?:CU_BA|ME|MA|CO|CHI|DI|MO|THIM|NU|NANG|BE_BUN|BE_NA|BE_MAM|BE_DAU|BE_SU|FEMALE)(?:_|$)/.test(asciiId)) {
    return "female";
  }
  // Note: ASCII "BA_..." could only be "Bà ..." when accent info isn't present in ID;
  // only infer "female" from ASCII ID if the raw string actually had "bà", not "ba".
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

function isVoiceCompatibleWithGender(voice: AppVoiceOption, gender: CharacterGender): boolean {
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

function getFallbackVoiceCatalogBuckets(catalogVoices: AppVoiceOption[]): {
  firstMaleVoice: AppVoiceOption;
  firstFemaleVoice: AppVoiceOption;
  defaultVoice: AppVoiceOption;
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
  catalogVoices: AppVoiceOption[];
  usedAppVoiceIds?: Set<string>;
}): AppVoiceOption | undefined {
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
  catalogVoices: AppVoiceOption[];
  defaultNarratorVoice: string;
  defaultNarratorLabel?: string;
  preferUnusedOnFallback?: boolean;
  usedAppVoiceIds?: Set<string>;
}): AppVoiceOption {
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

  // 1. Exact match by app voice ID in the app's current voice catalog (MUST match gender strictly)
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

  // 2. If requestedVoiceName matches gender & maps to a catalog voice, pick it (respecting age)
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

  // 3. Neutral narrator: use user's selected catalog voice if it exists in the catalog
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

  // 4. Deterministic age-aware & gender-locked selection from app catalog,
  // falling back strictly to the FIRST Male (Charon) or FIRST Female (Kore) voice in catalogVoices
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
  catalogVoices: AppVoiceOption[];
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

  const resolveNarratorCatalogVoice = (): AppVoiceOption => {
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

  // Ensure every characterId referenced by segments has a resolved profile strictly from catalogVoices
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

  // Sync speakerRole on segments to match resolved gender when hasDialogue is true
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
    catalogVoices?: AppVoiceOption[];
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
            // Unknown named speaker in a script -> keep consistent per characterId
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
const MAX_EMOTION_CACHE_SIZE = 80;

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
  catalogVoices: AppVoiceOption[];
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
                      description: "Exact voice id chosen from the provided app voice catalog (e.g. vi-f1, vi-m1, vi-m3, vi-c1)",
                    },
                    voiceName: {
                      type: Type.STRING,
                      description: "Exact matching apiId of that chosen app voice (ONLY one of Kore, Zephyr, Charon, Puck, Fenrir)",
                    },
                    ageStylePrompt: {
                      type: Type.STRING,
                      description: "Age and vocal timbre nuance cue in Vietnamese/English (e.g. 'giọng ông lão trầm khàn, chậm rãi')",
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
                      description: "Spoken text slice (with leading script label like 'Linh:' stripped if dialogue prefix)",
                    },
                    emotion: {
                      type: Type.STRING,
                      description:
                        "Detected deep emotion label such as sweet, joyful, excited, shocked, sad, choked_up, angry, tender, curious, neutral",
                    },
                    stylePrompt: {
                      type: Type.STRING,
                      description:
                        "English emotional delivery direction only (keeping regional accent locked)",
                    },
                    pauseAfterMs: {
                      type: Type.INTEGER,
                      description: "Natural silence pause in ms after this chunk (80 to 500; 260-390 on speaker change)",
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
  speaker?: SpeakerRole;
}

interface SpeakerVoiceConfigInput {
  speaker: SpeakerRole;
  voiceName: string;
}

function isDailyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /PerDay|GenerateRequestsPerDay|retry in \d+h|per_day|limit:\s*10\b/i.test(msg);
}

function formatGeminiApiError(
  err: unknown,
  fallbackMessage: string
): { statusCode: number; message: string } {
  const errObj = err as { status?: number; message?: string } | undefined;
  let statusCode =
    typeof errObj?.status === "number" && errObj.status >= 400 && errObj.status < 600
      ? errObj.status
      : 500;
  let rawMessage = typeof errObj?.message === "string" ? errObj.message : "";

  try {
    if (rawMessage.trim().startsWith("{")) {
      const parsed = JSON.parse(rawMessage) as {
        error?: { code?: number; message?: string; status?: string };
      };
      if (typeof parsed?.error?.code === "number" && statusCode === 500) {
        statusCode = parsed.error.code;
      }
      if (typeof parsed?.error?.message === "string") {
        rawMessage = parsed.error.message;
      }
    }
  } catch {
    // Ignore non-JSON error message
  }

  const keyCount = getConfiguredGeminiKeys().length;

  if (statusCode === 429 || /RESOURCE_EXHAUSTED|quota/i.test(rawMessage)) {
    if (isDailyQuotaError(err)) {
      return {
        statusCode: 429,
        message:
          keyCount > 1
            ? `Tất cả ${keyCount} API Key đã cấu hình trong Secrets đều đã dùng hết lượt trong ngày (giới hạn gói miễn phí của Google Gemini). Vui lòng đợi hệ thống làm mới hạn mức hoặc thêm API Key có bật thanh toán (Billing) trong Settings > Secrets.`
            : "API Key miễn phí đã dùng hết lượt tạo giọng nói trong ngày (giới hạn gói miễn phí của Google Gemini). Vui lòng đợi hệ thống làm mới hạn mức hoặc vào Settings > Secrets để chọn API Key có bật thanh toán (Billing) để tăng giới hạn.",
      };
    }
    return {
      statusCode: 429,
      message:
        keyCount > 1
          ? `Tất cả ${keyCount} API Key hiện tạm thời vượt quá giới hạn lượt gọi mỗi phút. Vui lòng đợi khoảng 30–60 giây rồi thử lại.`
          : "Hệ thống tạm thời vượt quá giới hạn lượt gọi mỗi phút. Vui lòng đợi khoảng 30–60 giây rồi thử lại.",
    };
  }

  if (
    statusCode === 401 ||
    statusCode === 403 ||
    /PERMISSION_DENIED|API_KEY_INVALID|API key not valid/i.test(rawMessage)
  ) {
    return {
      statusCode: statusCode === 403 ? 403 : 400,
      message:
        keyCount > 1
          ? `Tất cả ${keyCount} API Key đã cấu hình đều không hợp lệ hoặc chưa có quyền truy cập model này. Vui lòng kiểm tra lại các biến khóa trong Settings > Secrets.`
          : "API Key không hợp lệ hoặc chưa có quyền truy cập model này. Vui lòng kiểm tra GEMINI_API_KEY trong Settings > Secrets.",
    };
  }

  return {
    statusCode,
    message: rawMessage || fallbackMessage,
  };
}

const ttsResultCache = new Map<string, string>();
const MAX_TTS_CACHE_SIZE = 60;

function getCachedTts(key: string): string | undefined {
  const hit = ttsResultCache.get(key);
  if (!hit) return undefined;
  ttsResultCache.delete(key);
  ttsResultCache.set(key, hit);
  return hit;
}

function setCachedTts(key: string, audioBase64: string): void {
  if (ttsResultCache.has(key)) {
    ttsResultCache.delete(key);
  } else if (ttsResultCache.size >= MAX_TTS_CACHE_SIZE) {
    const oldestKey = ttsResultCache.keys().next().value;
    if (oldestKey) ttsResultCache.delete(oldestKey);
  }
  ttsResultCache.set(key, audioBase64);
}

async function generateBatchTtsAudio(params: {
  parts: TtsPartInput[];
  voiceName: string;
  speakerConfigs?: SpeakerVoiceConfigInput[];
  model: "gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts";
}): Promise<string[]> {
  const isMultiSpeaker =
    Array.isArray(params.speakerConfigs) && params.speakerConfigs.length === 2;

  const ttsContents = [
    {
      role: "user",
      parts: params.parts.map((p) => {
        const speechMetadata: Record<string, string> = {};
        if (isMultiSpeaker && p.speaker) {
          speechMetadata.speaker = p.speaker;
        }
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

  const ttsConfig = isMultiSpeaker
    ? {
        responseModalities: ["AUDIO"],
        speechConfig: {
          multiSpeakerVoiceConfig: {
            speakerVoiceConfigs: params.speakerConfigs!.map((sc) => ({
              speaker: sc.speaker,
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: sc.voiceName },
              },
            })),
          },
        },
      }
    : {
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

  const keys = getConfiguredGeminiKeys();
  const primaryScope = `tts:${primaryModel}`;
  const altScope = `tts:${altModel}`;
  const primaryHasFreshKey = keys.some((k) => !getKeyCooldown(k.apiKey, primaryScope));
  const altHasFreshKey = keys.some((k) => !getKeyCooldown(k.apiKey, altScope));

  // If primaryModel is cooled on every key while altModel still has fresh keys, prefer altModel first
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

interface TranscribeRequestBody {
  audioBase64?: unknown;
  mimeType?: unknown;
  language?: unknown;
}

interface CloneVoiceRequestBody {
  audioBase64?: unknown;
  mimeType?: unknown;
  profileName?: unknown;
}

const ALLOWED_APK_ORIGINS = new Set([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
  "ionic://localhost",
  "http://127.0.0.1",
  "https://127.0.0.1",
]);

function isAllowedCorsOrigin(
  origin: string | undefined,
  hostHeader: string | undefined
): boolean {
  if (!origin) return false;
  if (ALLOWED_APK_ORIGINS.has(origin)) return true;

  const extra = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return true;

  if (hostHeader) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === hostHeader) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function startServer() {
  const app = express();

  app.use("/api", (req: Request, res: Response, next) => {
    const origin = req.headers.origin;
    if (isAllowedCorsOrigin(origin, req.headers.host)) {
      res.setHeader("Access-Control-Allow-Origin", origin as string);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.post(
    "/api/tts",
    express.json({ limit: "1mb" }),
    async (req: Request, res: Response) => {
      try {
        if (getConfiguredGeminiKeys().length === 0) {
          res.status(500).json({
            error: "GEMINI_API_KEY environment variable is not configured on the server.",
          });
          return;
        }

        const body = (req.body ?? {}) as TTSRequestBody;
        const rawText = body.text;
        if (typeof rawText !== "string" || !rawText.trim()) {
          res.status(400).json({ error: "Vui lòng nhập văn bản cần chuyển đổi." });
          return;
        }
        if (rawText.length > MAX_TEXT_LENGTH) {
          res.status(400).json({
            error: `Văn bản vượt quá giới hạn ${MAX_TEXT_LENGTH} ký tự.`,
          });
          return;
        }

        const voiceName =
          typeof body.voiceId === "string" && ALLOWED_VOICES.has(body.voiceId)
            ? body.voiceId
            : "Kore";

        const speed =
          typeof body.speed === "number" && Number.isFinite(body.speed)
            ? Math.min(4.0, Math.max(0.25, body.speed))
            : 1.0;

        const pitch =
          typeof body.pitch === "number" && Number.isFinite(body.pitch)
            ? Math.min(20, Math.max(-20, body.pitch))
            : 0;

        const isSSML = Boolean(body.isSSML);
        const customStyle =
          typeof body.customStyle === "string"
            ? body.customStyle.trim().slice(0, 500)
            : "";
        const voiceLabel =
          typeof body.voiceName === "string" && body.voiceName.trim()
            ? body.voiceName.trim().slice(0, 80)
            : voiceName;
        const voiceDescription =
          typeof body.voiceDescription === "string" && body.voiceDescription.trim()
            ? body.voiceDescription.trim().slice(0, 200)
            : "Giọng đọc tự nhiên";
        const voiceType =
          typeof body.voiceType === "string" && body.voiceType.trim()
            ? body.voiceType.trim().slice(0, 20)
            : "neutral";
        const voiceRegion =
          typeof body.voiceRegion === "string" && body.voiceRegion.trim()
            ? body.voiceRegion.trim().toLowerCase().slice(0, 20)
            : undefined;
        const language =
          typeof body.language === "string" && /^[a-z]{2}$/i.test(body.language.trim())
            ? body.language.trim().toLowerCase()
            : "vi";
        const autoEmotion = body.autoEmotion === true;
        const autoDialogue = body.autoDialogue === true;
        const catalogVoices = normalizeAvailableVoices(body.availableVoices, language);
        const rawSpeed =
          typeof body.rawSpeed === "number" && Number.isFinite(body.rawSpeed)
            ? Math.min(4.0, Math.max(0.25, body.rawSpeed))
            : speed;
        const rawPitch =
          typeof body.rawPitch === "number" && Number.isFinite(body.rawPitch)
            ? Math.min(20, Math.max(-20, body.rawPitch))
            : pitch;

        const catalogSignature = catalogVoices
          .map((v) => `${v.id}:${v.apiId}:${v.type}`)
          .join(",");
        const cacheKey = JSON.stringify([
          "v7-strict-gender",
          rawText.trim(),
          voiceName,
          voiceType,
          speed,
          pitch,
          rawSpeed,
          rawPitch,
          isSSML,
          customStyle,
          Boolean(body.useVoiceDesign),
          voiceRegion ?? "",
          language,
          autoEmotion,
          autoDialogue,
          catalogSignature,
        ]);
        const cachedAudio = getCachedTts(cacheKey);
        if (cachedAudio) {
          res.json({
            audioBase64: cachedAudio,
            mimeType: "audio/wav",
          });
          return;
        }

        const voiceAnchor = resolveVoiceLockAnchor({
          voiceId: voiceName,
          voiceLabel,
          voiceDescription,
          voiceType,
          voiceRegion,
          customStyle,
          language,
        });

        // Fast Mode (both autoEmotion and autoDialogue OFF) or SSML:
        // Skip Gemini emotion/dialogue pre-analysis and synthesize directly in 1 call (unless > 4500 chars)
        let analysis: EmotionAnalysisResult;
        if (isSSML || (!autoEmotion && !autoDialogue)) {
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
            voiceId: voiceName,
            voiceLabel,
            voiceDescription,
            voiceType,
            useVoiceDesign: Boolean(body.useVoiceDesign),
            language,
            voiceAnchor,
            customStyle,
            detectEmotion: autoEmotion,
            detectDialogue: autoDialogue,
            catalogVoices,
          });
        }

        const segments = analysis.segments;
        if (segments.length === 0) {
          res.status(400).json({ error: "Vui lòng nhập văn bản cần chuyển đổi." });
          return;
        }

        // Build per-character voice profile map strictly from the app's voice catalog.
        // In multi-speaker dialogue mode (hasDialogue = true), personal cloned voice designs
        // are bypassed so every character retains a distinct, natural voice from the catalog.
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
          const fallbackCatalogVoice =
            analysis.hasDialogue
              ? fallbackGender === "male"
                ? firstMaleVoice
                : firstFemaleVoice
              : catalogVoices.find((v) => v.apiId === voiceName) ?? firstFemaleVoice;
          const fallbackVoiceName = analysis.hasDialogue
            ? fallbackCatalogVoice.apiId
            : voiceName;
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

        // Group contiguous segments belonging to the SAME characterId (and voiceName)
        // into explicit single-speaker TTS batches so every character strictly enforces
        // its own prebuiltVoiceConfig.voiceName from the app catalog.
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

        const effectiveBaseSpeed = analysis.hasDialogue ? rawSpeed : speed;
        const effectiveBasePitch = analysis.hasDialogue ? rawPitch : pitch;
        const allowClonedVoiceDesign =
          !analysis.hasDialogue && (Boolean(body.useVoiceDesign) || Boolean(customStyle));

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
            const batchRole = batch[0].seg.speakerRole;
            let batchVoiceName =
              analysis.hasDialogue && ALLOWED_VOICES.has(batchChar.voiceName)
                ? batchChar.voiceName
                : voiceName;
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

              // Continuity context from the SAME character's recent lines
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
                analysis.hasDialogue && language === "vi"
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
                  language === "vi"
                    ? `${genderPrefixVi} (${ageLabelVi}) cho nhân vật ${charProfile.displayName} (mẫu "${charProfile.appVoiceName}", ${charProfile.ageStylePrompt}), tiếng Việt miền Nam chuẩn Sài Gòn mềm mại, giữ nguyên giới tính và âm sắc cố định xuyên suốt hội thoại`
                    : `${genderEnLock} for character ${charProfile.displayName} (${charProfile.ageGroup}, preset ${charProfile.appVoiceName}, ${charProfile.ageStylePrompt})`;
                rolePersonaDesc = `${genderEnLock}. Fixed character "${charProfile.displayName}" (${charProfile.gender}, ${charProfile.ageGroup}, ${charProfile.ageStylePrompt}): ${charProfile.personaPromptEn}`;
              }

              const applyCustomStyle = allowClonedVoiceDesign && Boolean(customStyle);
              const includeRoleDirectiveVi =
                !applyCustomStyle || !customStyle.includes(roleDirectiveVi);

              const lockedPrefix = [
                includeRoleDirectiveVi ? roleDirectiveVi : "",
                analysis.hasDialogue ? regionEnDirective : "",
                rolePersonaDesc,
                applyCustomStyle ? customStyle.slice(0, 420) : "",
                continuityPrompt,
              ]
                .filter(Boolean)
                .join(". ");

              const combinedStyle = isSSML
                ? customStyle || undefined
                : [lockedPrefix, seg.stylePrompt, speedPitchStyle]
                    .filter(Boolean)
                    .join(". ");

              return {
                text: seg.text,
                style: combinedStyle,
              };
            });

            console.log(
              `[TTS Dialogue] Batch #${bIdx + 1}/${batches.length} | char=${batchChar.characterId} (${batchChar.displayName}) | appVoice=${batchChar.appVoiceId} (${batchChar.appVoiceName}) | role=${batchRole} | voiceName=${batchVoiceName} | model=${batchModel} | parts=${batchParts.length}`
            );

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
          res.status(502).json({ error: "Không nhận được dữ liệu âm thanh từ API." });
          return;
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

        setCachedTts(cacheKey, mergedAudioBase64);

        res.json({
          audioBase64: mergedAudioBase64,
          mimeType: "audio/wav",
        });
      } catch (error: unknown) {
        const formatted = formatGeminiApiError(
          error,
          "Không thể tạo giọng nói từ máy chủ Gemini."
        );
        if (formatted.statusCode === 429) {
          console.warn("Gemini TTS quota exhausted:", formatted.message);
        } else {
          console.error("Gemini TTS API Error:", error);
        }
        res.status(formatted.statusCode).json({ error: formatted.message });
      }
    }
  );

  app.post(
    "/api/transcribe",
    express.json({ limit: "15mb" }),
    async (req: Request, res: Response) => {
      try {
        if (getConfiguredGeminiKeys().length === 0) {
          res.status(500).json({
            error: "GEMINI_API_KEY environment variable is not configured on the server.",
          });
          return;
        }

        const body = (req.body ?? {}) as TranscribeRequestBody;
        const rawAudio = body.audioBase64;

        if (typeof rawAudio !== "string" || !rawAudio.trim()) {
          res.status(400).json({ error: "Không tìm thấy dữ liệu âm thanh để nhận diện." });
          return;
        }

        if (rawAudio.length > MAX_AUDIO_BASE64_LENGTH) {
          res.status(400).json({ error: "Đoạn ghi âm quá lớn. Vui lòng thu ngắn hơn." });
          return;
        }

        const mimeType = normalizeAudioMimeType(body.mimeType);

        const langCode =
          typeof body.language === "string" && /^[a-z]{2}$/.test(body.language)
            ? body.language
            : "vi";

        const audioPart = {
          inlineData: {
            mimeType,
            data: rawAudio,
          },
        };

        const promptText = `Transcribe this spoken audio accurately (expected language code: ${langCode}). Return only the transcribed text with proper punctuation and capitalization, without commentary or timestamps.`;
        const contents = [
          {
            role: "user",
            parts: [audioPart, { text: promptText }],
          },
        ];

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

        const transcribedText = (response.text ?? "").trim();
        res.json({ text: transcribedText });
      } catch (error: unknown) {
        console.error("Gemini Transcribe API Error:", error);
        const formatted = formatGeminiApiError(
          error,
          "Không thể nhận diện giọng nói từ máy chủ."
        );
        res.status(formatted.statusCode).json({ error: formatted.message });
      }
    }
  );

  app.post(
    "/api/clone-voice",
    express.json({ limit: "15mb" }),
    async (req: Request, res: Response) => {
      try {
        if (getConfiguredGeminiKeys().length === 0) {
          res.status(500).json({
            error: "GEMINI_API_KEY environment variable is not configured on the server.",
          });
          return;
        }

        const body = (req.body ?? {}) as CloneVoiceRequestBody;
        const rawAudio = body.audioBase64;
        if (typeof rawAudio !== "string" || !rawAudio.trim()) {
          res.status(400).json({ error: "Vui lòng thu âm hoặc tải lên mẫu giọng nói của bạn." });
          return;
        }
        if (rawAudio.length > MAX_AUDIO_BASE64_LENGTH) {
          res.status(400).json({ error: "Mẫu giọng nói quá lớn. Vui lòng thu ngắn dưới 60 giây." });
          return;
        }

        const mimeType = normalizeAudioMimeType(body.mimeType);
        const profileName =
          typeof body.profileName === "string" && body.profileName.trim()
            ? body.profileName.trim().slice(0, 60)
            : "Giọng của tôi";

        const audioPart = {
          inlineData: {
            mimeType,
            data: rawAudio,
          },
        };

        const analysisPrompt =
          `Analyze the speaker's voice in this audio sample for Voice Design cloning (profile name: "${profileName}"). ` +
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
                    description: "English voice design style description including regional Vietnamese accent for speechMetadata.style",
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

        const hintText = `${profileName} ${rawSummary} ${sampleTranscript}`.toLowerCase();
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
        // Prefer Southern-aligned prebuilt bases when cloning a Southern voice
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

        res.json({
          baseVoice,
          region,
          stylePrompt,
          summaryVi,
          pitchOffset,
          speakingRate,
          sampleTranscript,
        });
      } catch (error: unknown) {
        console.error("Gemini Clone Voice Error:", error);
        const formatted = formatGeminiApiError(
          error,
          "Không thể phân tích và sao chép giọng nói từ máy chủ."
        );
        res.status(formatted.statusCode).json({ error: formatted.message });
      }
    }
  );

  app.use(
    "/api",
    (
      err: unknown,
      _req: Request,
      res: Response,
      _next: express.NextFunction
    ) => {
      const errObj = err as { status?: number; statusCode?: number; type?: string } | undefined;
      const status =
        typeof errObj?.status === "number"
          ? errObj.status
          : typeof errObj?.statusCode === "number"
            ? errObj.statusCode
            : 500;
      const message =
        errObj?.type === "entity.too.large"
          ? "Dữ liệu gửi lên vượt quá giới hạn cho phép."
          : errObj?.type === "entity.parse.failed"
            ? "Dữ liệu JSON gửi lên không hợp lệ."
            : "Lỗi máy chủ xử lý API.";
      res.status(status).json({ error: message });
    }
  );

  const isProduction =
    process.env.NODE_ENV === "production" || process.env.npm_lifecycle_event === "start";

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, "dist");
    app.use(express.static(distPath));
    app.use((req: Request, res: Response, next) => {
      if (req.method === "GET" && !req.path.startsWith("/api")) {
        res.sendFile(path.join(distPath, "index.html"));
      } else {
        next();
      }
    });
  }

  const server = http.createServer(app);
  server.requestTimeout = 300_000;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 256 * 1024,
  });

  server.on("upgrade", (request: IncomingMessage, socket, head) => {
    try {
      const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
      if (url.pathname !== "/api/live") {
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (clientWs) => {
        wss.emit("connection", clientWs, request);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on("connection", async (clientWs: WebSocket, request: IncomingMessage) => {
    const initialKeys = getConfiguredGeminiKeys();
    if (initialKeys.length === 0) {
      clientWs.send(
        JSON.stringify({
          error: "GEMINI_API_KEY environment variable is not configured on the server.",
        })
      );
      clientWs.close(1011, "Missing API key");
      return;
    }

    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    const requestedVoice = url.searchParams.get("voiceId") || "Zephyr";
    const voiceName = ALLOWED_VOICES.has(requestedVoice) ? requestedVoice : "Zephyr";

    type LiveSessionInstance = Awaited<ReturnType<GeminiClientBundle["liveAi"]["live"]["connect"]>>;
    let clientClosed = false;
    let initialReadySent = false;
    let session: LiveSessionInstance | null = null;
    const triedKeyIndices = new Set<number>();

    const sendSafe = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === 1) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const closeActiveSession = () => {
      try {
        session?.close();
      } catch {
        // Ignore close errors
      }
      session = null;
    };

    clientWs.on("close", () => {
      clientClosed = true;
      closeActiveSession();
    });

    clientWs.on("error", () => {
      clientClosed = true;
      closeActiveSession();
    });

    clientWs.on("message", (rawData) => {
      if (!session || clientClosed) return;
      try {
        const parsed = JSON.parse(rawData.toString()) as { audio?: unknown };
        if (
          typeof parsed.audio === "string" &&
          parsed.audio.length > 0 &&
          parsed.audio.length <= MAX_LIVE_AUDIO_CHUNK_BASE64
        ) {
          session.sendRealtimeInput({
            audio: {
              data: parsed.audio,
              mimeType: "audio/pcm;rate=16000",
            },
          });
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    const connectLiveWithFallback = async (): Promise<void> => {
      const keys = getConfiguredGeminiKeys();
      const candidateOrder = getCandidateKeyOrder(keys, {
        allowCooledFallback: true,
        scope: "live",
      }).filter((idx) => !triedKeyIndices.has(idx));

      let lastError: unknown;

      for (let i = 0; i < candidateOrder.length; i++) {
        if (clientClosed) return;

        const keyIndex = candidateOrder[i];
        const keyMeta = keys[keyIndex];
        triedKeyIndices.add(keyIndex);
        const clients = getGeminiClientBundle(keyMeta.apiKey);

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
                // Ready is emitted once setupComplete resolves below
              },
              onmessage: (message: LiveServerMessage) => {
                if (clientClosed || rotatedMidSession) return;
                const content = message.serverContent;

                if (content?.inputTranscription?.text) {
                  sendSafe({ inputTranscript: content.inputTranscription.text });
                }
                if (content?.outputTranscription?.text) {
                  sendSafe({ outputTranscript: content.outputTranscription.text });
                }
                for (const part of content?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    sendSafe({ audio: part.inlineData.data });
                  }
                }
                if (content?.interrupted) {
                  sendSafe({ interrupted: true });
                }
                if (content?.turnComplete) {
                  sendSafe({ turnComplete: true });
                }
              },
              onerror: (err: unknown) => {
                if (!connected || clientClosed || rotatedMidSession) return;
                const reason = classifyRotatableGeminiError(err);
                if (reason && triedKeyIndices.size < keys.length) {
                  rotatedMidSession = true;
                  markGeminiKeyUnavailable(keys, keyIndex, reason, "live");
                  console.warn(
                    `[GeminiKeyFallback:live-active] ${keyMeta.envName} failed (${reason}), reconnecting AI Live with next key.`
                  );
                  closeActiveSession();
                  void connectLiveWithFallback();
                  return;
                }
                console.error("Gemini Live Session Error:", err);
                const formatted = formatGeminiApiError(
                  err,
                  "Kết nối AI Live gặp sự cố."
                );
                sendSafe({ error: formatted.message });
              },
              onclose: (event?: { code?: number; reason?: string }) => {
                if (!connected || clientClosed || rotatedMidSession) return;
                const closeErr = event?.reason
                  ? { status: event.code === 1008 ? 403 : undefined, message: event.reason }
                  : undefined;
                const reason = closeErr ? classifyRotatableGeminiError(closeErr) : null;
                if (reason && triedKeyIndices.size < keys.length) {
                  rotatedMidSession = true;
                  markGeminiKeyUnavailable(keys, keyIndex, reason, "live");
                  console.warn(
                    `[GeminiKeyFallback:live-close] ${keyMeta.envName} closed (${reason}), reconnecting AI Live with next key.`
                  );
                  closeActiveSession();
                  void connectLiveWithFallback();
                  return;
                }
                if (clientWs.readyState === 1) {
                  clientWs.close(1000, "Live session closed");
                }
              },
            },
          });

          if (clientClosed) {
            liveSession.close();
            return;
          }

          connected = true;
          markGeminiKeyHealthy(keys, keyIndex, "live");
          session = liveSession;
          if (!initialReadySent) {
            initialReadySent = true;
            sendSafe({ ready: true });
          }
          return;
        } catch (err: unknown) {
          lastError = err;
          const rotatableReason = classifyRotatableGeminiError(err);
          if (rotatableReason) {
            markGeminiKeyUnavailable(keys, keyIndex, rotatableReason, "live");
            const hasMore = i < candidateOrder.length - 1;
            console.warn(
              `[GeminiKeyFallback:live-connect] ${keyMeta.envName} failed (${rotatableReason})${
                hasMore
                  ? `, switching to ${keys[candidateOrder[i + 1]].envName}`
                  : ", all candidate keys exhausted"
              }.`
            );
            continue;
          }
          break;
        }
      }

      if (!clientClosed) {
        console.error("Gemini Live Connect Error:", lastError);
        const formatted = formatGeminiApiError(
          lastError,
          "Không thể kết nối với AI Live."
        );
        sendSafe({ error: formatted.message });
        if (clientWs.readyState === 1) {
          clientWs.close(1011, "Live connect failed");
        }
      }
    };

    await connectLiveWithFallback();
  });

  const port = Number(process.env.PORT) || 3000;
  server.listen(port, "0.0.0.0", () => {
    console.log(`Server running at http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
