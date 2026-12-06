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

export function getApiBaseUrl(): string {
  const raw = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "";
  return raw.trim().replace(/\/+$/, "");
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

function buildApiUrl(path: string): string {
  const baseUrl = getApiBaseUrl();
  if (!baseUrl && isNativeWebView()) {
    throw new Error(
      "Ứng dụng APK chưa được cấu hình địa chỉ máy chủ (VITE_API_BASE_URL). Hãy thiết lập VITE_API_BASE_URL trong GitHub trước khi build APK."
    );
  }
  return baseUrl ? `${baseUrl}${path}` : path;
}

export function getLiveWebSocketUrl(voiceId: string): string {
  const baseUrl = getApiBaseUrl();
  const voiceParam = encodeURIComponent(voiceId || "Zephyr");

  if (baseUrl) {
    const parsed = new URL(baseUrl);
    const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProtocol}//${parsed.host}/api/live?voiceId=${voiceParam}`;
  }

  if (isNativeWebView()) {
    throw new Error(
      "Ứng dụng APK chưa được cấu hình địa chỉ máy chủ (VITE_API_BASE_URL) cho tính năng AI Live."
    );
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
