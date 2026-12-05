import { GoogleGenAI } from "@google/genai";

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

const ALLOWED_VOICES = new Set(["Kore", "Zephyr", "Charon", "Puck", "Fenrir"]);
const ALLOWED_AUDIO_MIME_TYPES = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/mpeg",
  "audio/aac",
]);

function getClients() {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) {
    throw new Error("Chưa cấu hình GEMINI_API_KEY.");
  }

  const ai = new GoogleGenAI({ apiKey });
  const ttsAi = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
  });

  return { ai, ttsAi };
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

export async function generateSpeech({
  text,
  voiceId,
  speed,
  pitch,
  isSSML,
}: TTSRequest): Promise<string> {
  if (!text || !text.trim()) {
    throw new Error("Vui lòng nhập văn bản cần chuyển đổi.");
  }

  const { ttsAi } = getClients();

  const voiceName =
    typeof voiceId === "string" && ALLOWED_VOICES.has(voiceId)
      ? voiceId
      : "Kore";

  const safeSpeed =
    typeof speed === "number" && Number.isFinite(speed)
      ? Math.min(4.0, Math.max(0.25, speed))
      : 1.0;

  const safePitch =
    typeof pitch === "number" && Number.isFinite(pitch)
      ? Math.min(20, Math.max(-20, pitch))
      : 0;

  const style = isSSML ? undefined : buildSpeechStyle(safeSpeed, safePitch);

  const response = await ttsAi.models.generateContent({
    model: "gemini-3.8-flash-lite-tts",
    contents: [
      {
        role: "user",
        parts: [
          {
            text,
            ...(style ? { speechMetadata: { style } } : {}),
          },
        ],
      },
    ],
    config: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
    },
  });

  const base64Audio =
    response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;

  if (!base64Audio) {
    throw new Error("Không nhận được dữ liệu âm thanh từ API.");
  }

  return base64Audio;
}

export async function transcribeSpeech({
  audioBase64,
  mimeType,
  language,
}: TranscribeRequest): Promise<string> {
  if (!audioBase64 || !audioBase64.trim()) {
    throw new Error("Không tìm thấy dữ liệu âm thanh để nhận diện.");
  }

  const { ai, ttsAi } = getClients();

  const rawMime =
    typeof mimeType === "string"
      ? mimeType.split(";")[0].trim().toLowerCase()
      : "audio/webm";
  const safeMime = ALLOWED_AUDIO_MIME_TYPES.has(rawMime)
    ? rawMime
    : "audio/webm";

  const langCode =
    typeof language === "string" && /^[a-z]{2}$/.test(language)
      ? language
      : "vi";

  const audioPart = {
    inlineData: {
      mimeType: safeMime,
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

  let response;
  try {
    response = await ttsAi.models.generateContent({
      model: "gemini-3.5-transcribe",
      contents,
    });
  } catch (primaryError: unknown) {
    const primaryStatus = (primaryError as { status?: number } | undefined)
      ?.status;
    if (primaryStatus === 404) {
      response = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents,
      });
    } else {
      throw primaryError;
    }
  }

  return (response.text ?? "").trim();
}
