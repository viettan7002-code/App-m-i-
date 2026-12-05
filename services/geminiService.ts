import { GoogleGenAI, Modality } from "@google/genai";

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

function getAI() {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) {
    throw new Error("Chưa cấu hình GEMINI_API_KEY.");
  }
  return new GoogleGenAI({ apiKey });
}

export async function generateSpeech({
  text,
  voiceId,
  speed,
  pitch,
  isSSML,
}: TTSRequest): Promise<string> {
  const ai = getAI();

  const speedHint =
    speed !== 1 ? ` với tốc độ đọc khoảng ${speed}x` : "";
  const pitchHint =
    pitch !== 0 ? ` và cao độ điều chỉnh ${pitch}` : "";
  const prompt = isSSML
    ? `Hãy đọc nội dung SSML sau${speedHint}${pitchHint}:\n${text}`
    : `Hãy đọc chính xác đoạn văn bản sau${speedHint}${pitchHint}, không thêm lời bình luận:\n${text}`;

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash-preview-tts",
    contents: [{ parts: [{ text: prompt }] }],
    config: {
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: voiceId || "Kore",
          },
        },
      },
    },
  });

  const audioBase64 =
    response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;

  if (!audioBase64) {
    throw new Error("No audio data received from the API.");
  }

  return audioBase64;
}

export async function transcribeSpeech({
  audioBase64,
  mimeType,
  language,
}: TranscribeRequest): Promise<string> {
  const ai = getAI();

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [
      {
        parts: [
          {
            inlineData: {
              data: audioBase64,
              mimeType: mimeType || "audio/webm",
            },
          },
          {
            text: `Chuyển đổi chính xác đoạn ghi âm này thành văn bản (${language || "Tiếng Việt"}). Chỉ trả về nội dung văn bản nghe được, không giải thích gì thêm.`,
          },
        ],
      },
    ],
  });

  return response.text?.trim() || "";
}
