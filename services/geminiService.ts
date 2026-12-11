export interface TTSRequest {
  text: string;
  voiceId: string;
  speed: number;
  pitch: number;
  isSSML: boolean;
}

export interface TranscribeRequest {
  audioBase64: string;
  mimeType: string;
  language: string;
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

export function getApiBaseUrl(): string {
  const customUrl = getStoredCustomApiBaseUrl();
  if (customUrl) return customUrl;

  const envUrl = normalizeBaseUrl(
    (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? ""
  );
  if (envUrl) return envUrl;
  if (isNativeWebView()) return DEFAULT_APK_API_BASE_URL;
  return "";
}

function isAiStudioGateUrl(url: string): boolean {
  return /^https:\/\/ais-(dev|pre)-[^/]+\.run\.app/i.test(url);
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
      return `Máy chủ (${baseUrl || window.location.origin}) đang yêu cầu đăng nhập AI Studio nên APK bên ngoài không thể kết nối. Hãy triển khai backend lên máy chủ công khai (Render, Railway, Cloud Run...) và cập nhật URL HTTPS máy chủ.`;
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

export async function generateSpeech({
  text,
  voiceId,
  speed,
  pitch,
  isSSML,
}: TTSRequest): Promise<string> {
  const response = await fetch(buildApiUrl("/api/tts"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      voiceId,
      speed,
      pitch,
      isSSML,
    }),
  });

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    const diag = await diagnoseBackendConnection();
    throw new Error(diag || "Không thể kết nối máy chủ để tạo giọng nói.");
  }

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(data?.error || "Không thể kết nối máy chủ để tạo giọng nói.");
  }

  if (!data?.audioBase64) {
    throw new Error("No audio data received from the API.");
  }

  return data.audioBase64;
}

export async function transcribeSpeech({
  audioBase64,
  mimeType,
  language,
}: TranscribeRequest): Promise<string> {
  const response = await fetch(buildApiUrl("/api/transcribe"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      audioBase64,
      mimeType,
      language,
    }),
  });

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    const diag = await diagnoseBackendConnection();
    throw new Error(diag || "Không thể nhận diện giọng nói từ máy chủ.");
  }

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(data?.error || "Không thể nhận diện giọng nói từ máy chủ.");
  }

  return typeof data?.text === "string" ? data.text : "";
}
