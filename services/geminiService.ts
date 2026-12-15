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

const DEFAULT_APK_API_BASE_URL =
  "https://ais-pre-mud4inme74a5nw6haea7p7-539491880276.asia-southeast1.run.app";
const CUSTOM_API_BASE_URL_STORAGE_KEY = "tts_custom_api_base_url";

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return "";
  }
}

export function isNativeWebView(): boolean {
  if (typeof window === "undefined") return false;
  const cap = (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (cap?.isNativePlatform?.()) return true;
  return (
    window.location.protocol === "capacitor:" ||
    window.location.protocol === "file:"
  );
}

export function getStoredCustomApiBaseUrl(): string {
  if (typeof window === "undefined") return "";
  try {
    const stored = window.localStorage.getItem(CUSTOM_API_BASE_URL_STORAGE_KEY) || "";
    return normalizeBaseUrl(stored);
  } catch {
    return "";
  }
}

export function setCustomApiBaseUrl(rawUrl: string): string {
  const normalized = normalizeBaseUrl(rawUrl);
  if (typeof window !== "undefined") {
    try {
      if (normalized) {
        window.localStorage.setItem(CUSTOM_API_BASE_URL_STORAGE_KEY, normalized);
      } else {
        window.localStorage.removeItem(CUSTOM_API_BASE_URL_STORAGE_KEY);
      }
    } catch {
      // Ignore storage access failures
    }
  }
  return normalized;
}

function isAiStudioGateUrl(url: string): boolean {
  return /^https:\/\/ais-(dev|pre)-[^/]+\.run\.app/i.test(url);
}

export function getApiBaseUrl(): string {
  const customUrl = getStoredCustomApiBaseUrl();

  if (isNativeWebView()) {
    if (customUrl) return customUrl;
    const envUrl = normalizeBaseUrl(
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? ""
    );
    return envUrl || DEFAULT_APK_API_BASE_URL;
  }

  // In a regular web browser, always use same-origin `/api/*` unless the user
  // explicitly configured a reachable non-preview backend server URL.
  if (customUrl && typeof window !== "undefined") {
    try {
      const parsed = new URL(customUrl);
      if (parsed.origin !== window.location.origin && !isAiStudioGateUrl(customUrl)) {
        return customUrl;
      }
    } catch {
      // Ignore malformed custom URL in browser mode
    }
  }

  return "";
}

function buildApiUrl(path: string): string {
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) return path;

  if (typeof window !== "undefined" && !isNativeWebView()) {
    try {
      if (new URL(baseUrl).origin === window.location.origin) {
        return path;
      }
    } catch {
      // Ignore URL parse check fallback
    }
  }

  return `${baseUrl}${path}`;
}

export function getLiveWebSocketUrl(voiceId: string): string {
  const baseUrl = getApiBaseUrl();
  const voiceParam = encodeURIComponent(voiceId || "Zephyr");

  if (baseUrl) {
    const parsed = new URL(baseUrl);
    const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${wsProtocol}//${parsed.host}${basePath}/api/live?voiceId=${voiceParam}`;
  }

  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProtocol}//${window.location.host}/api/live?voiceId=${voiceParam}`;
}

export async function diagnoseBackendConnection(): Promise<string | null> {
  const baseUrl = getApiBaseUrl();
  const healthUrl = buildApiUrl("/api/health");

  try {
    const response = await fetch(healthUrl, {
      method: "GET",
      redirect: "manual",
    });

    if (
      response.type === "opaqueredirect" ||
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      return `Máy chủ (${baseUrl || window.location.origin}) đang yêu cầu đăng nhập AI Studio nên thiết bị bên ngoài không thể kết nối. Hãy triển khai backend lên máy chủ công khai (Render, Railway, Cloud Run...) và cập nhật URL HTTPS máy chủ.`;
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      return `Máy chủ (${baseUrl || window.location.origin}) không trả về API JSON hợp lệ (có thể bị chặn xác thực hoặc sai URL).`;
    }

    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      return `Máy chủ API trả về lỗi (${response.status}). Vui lòng kiểm tra lại dịch vụ backend.`;
    }

    return null;
  } catch {
    if (baseUrl && isAiStudioGateUrl(baseUrl) && isNativeWebView()) {
      return `URL máy chủ mặc định (${baseUrl}) là bản xem trước nội bộ của AI Studio nên bị chặn từ APK bên ngoài. Hãy triển khai server.ts lên máy chủ công khai (Render, Railway, Cloud Run...) rồi đổi URL máy chủ HTTPS.`;
    }
    return `Không thể kết nối tới máy chủ backend (${baseUrl || window.location.origin}). Vui lòng kiểm tra mạng hoặc URL máy chủ HTTPS.`;
  }
}

async function postApiJson<T>(
  path: string,
  payload: Record<string, unknown>,
  fallbackError: string
): Promise<T> {
  const url = buildApiUrl(path);
  const bodyStr = JSON.stringify(payload);
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: bodyStr,
      });
    } catch {
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      const diag = await diagnoseBackendConnection();
      throw new Error(diag || fallbackError);
    }

    if (
      attempt < maxAttempts &&
      (response.status === 502 || response.status === 503 || response.status === 504)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      continue;
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      const diag = await diagnoseBackendConnection();
      if (diag) {
        throw new Error(diag);
      }
      throw new Error(
        response.status >= 500
          ? `Máy chủ tạm thời quá tải hoặc đang khởi động lại (HTTP ${response.status}). Vui lòng thử lại sau vài giây.`
          : fallbackError
      );
    }

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(data?.error || fallbackError);
    }

    return (data ?? {}) as T;
  }

  throw new Error(fallbackError);
}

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
  const enableEmotion = Boolean(autoEmotion);
  const enableDialogue = Boolean(autoDialogue);

  const cacheKey = JSON.stringify([
    text.trim(),
    voiceId,
    Number(speed.toFixed(2)),
    Math.round(pitch * 10) / 10,
    Boolean(isSSML),
    customStyle ?? "",
    Boolean(useVoiceDesign),
    voiceName ?? "",
    voiceRegion ?? "",
    language ?? "vi",
    enableEmotion,
    enableDialogue,
    rawSpeed ?? speed,
    rawPitch ?? pitch,
  ]);

  const cached = ttsSessionCache.get(cacheKey);
  if (cached) {
    ttsSessionCache.delete(cacheKey);
    ttsSessionCache.set(cacheKey, cached);
    return cached;
  }

  const data = await postApiJson<{ audioBase64?: string }>(
    "/api/tts",
    {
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
      autoEmotion: enableEmotion,
      autoDialogue: enableDialogue,
      rawSpeed,
      rawPitch,
      ...(Array.isArray(availableVoices) && availableVoices.length > 0
        ? { availableVoices }
        : {}),
    },
    "Không thể kết nối máy chủ để tạo giọng nói."
  );

  if (!data?.audioBase64) {
    throw new Error("No audio data received from the API.");
  }

  if (ttsSessionCache.size >= MAX_CLIENT_TTS_CACHE) {
    const oldestKey = ttsSessionCache.keys().next().value;
    if (oldestKey) ttsSessionCache.delete(oldestKey);
  }
  ttsSessionCache.set(cacheKey, data.audioBase64);

  return data.audioBase64;
}

export async function transcribeSpeech({
  audioBase64,
  mimeType,
  language,
}: TranscribeRequest): Promise<string> {
  const data = await postApiJson<{ text?: string }>(
    "/api/transcribe",
    {
      audioBase64,
      mimeType,
      language,
    },
    "Không thể nhận diện giọng nói từ máy chủ."
  );

  return typeof data?.text === "string" ? data.text : "";
}

export async function cloneVoiceProfile({
  audioBase64,
  mimeType,
  profileName,
}: CloneVoiceRequest): Promise<CloneVoiceResponse> {
  const data = await postApiJson<Partial<CloneVoiceResponse>>(
    "/api/clone-voice",
    {
      audioBase64,
      mimeType,
      profileName,
    },
    "Không thể kết nối máy chủ để phân tích và sao chép giọng nói."
  );

  return {
    baseVoice: typeof data?.baseVoice === "string" ? data.baseVoice : "Zephyr",
    region: typeof data?.region === "string" ? data.region : undefined,
    stylePrompt: typeof data?.stylePrompt === "string" ? data.stylePrompt : "",
    summaryVi: typeof data?.summaryVi === "string" ? data.summaryVi : "",
    pitchOffset: typeof data?.pitchOffset === "number" ? data.pitchOffset : 0,
    speakingRate: typeof data?.speakingRate === "number" ? data.speakingRate : 1.0,
    sampleTranscript: typeof data?.sampleTranscript === "string" ? data.sampleTranscript : "",
  };
}
