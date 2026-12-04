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

export async function generateSpeech({
  text,
  voiceId,
  speed,
  pitch,
  isSSML,
}: TTSRequest): Promise<string> {
  const response = await fetch("/api/tts", {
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
    throw new Error(data?.error || "Failed to generate speech from server.");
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
  const response = await fetch("/api/transcribe", {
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
