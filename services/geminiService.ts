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

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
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

export function getApiBaseUrl(): string {
  const envUrl = normalizeBaseUrl(
    (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? ""
  );
  if (envUrl) return envUrl;
  if (isNativeWebView()) return DEFAULT_APK_API_BASE_URL;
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

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(data?.error || "Không thể nhận diện giọng nói từ máy chủ.");
  }

  return typeof data?.text === "string" ? data.text : "";
}
