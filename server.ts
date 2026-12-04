import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import type { Request, Response } from "express";
import { GoogleGenAI } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_VOICES = new Set(["Kore", "Zephyr", "Charon", "Puck", "Fenrir"]);
const ALLOWED_AUDIO_MIME_TYPES = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/mpeg",
  "audio/aac",
]);
const MAX_TEXT_LENGTH = 50000;
const MAX_AUDIO_BASE64_LENGTH = 15_000_000;

// Shared Gemini client for general tasks & audio transcription
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Dedicated v1beta client for Gemini 3.8 TTS (speechMetadata / speechConfig require v1beta)
const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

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

interface TTSRequestBody {
  text?: unknown;
  voiceId?: unknown;
  speed?: unknown;
  pitch?: unknown;
  isSSML?: unknown;
}

interface TranscribeRequestBody {
  audioBase64?: unknown;
  mimeType?: unknown;
  language?: unknown;
}

async function startServer() {
  const app = express();

  app.post(
    "/api/tts",
    express.json({ limit: "1mb" }),
    async (req: Request, res: Response) => {
      try {
        if (!process.env.GEMINI_API_KEY) {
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
        const style = isSSML ? undefined : buildSpeechStyle(speed, pitch);

        const response = await ttsAi.models.generateContent({
          model: "gemini-3.8-flash-lite-tts",
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: rawText,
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

        const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        const base64Audio = inlineData?.data;

        if (!base64Audio) {
          res.status(502).json({ error: "Không nhận được dữ liệu âm thanh từ API." });
          return;
        }

        res.json({
          audioBase64: base64Audio,
          mimeType: inlineData?.mimeType || "audio/wav",
        });
      } catch (error: unknown) {
        console.error("Gemini TTS API Error:", error);
        const errObj = error as { status?: number; message?: string } | undefined;
        const statusCode =
          typeof errObj?.status === "number" && errObj.status >= 400 && errObj.status < 600
            ? errObj.status
            : 500;
        const message =
          errObj?.message || "Failed to generate speech from Gemini API.";
        res.status(statusCode).json({ error: message });
      }
    }
  );

  app.post(
    "/api/transcribe",
    express.json({ limit: "15mb" }),
    async (req: Request, res: Response) => {
      try {
        if (!process.env.GEMINI_API_KEY) {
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

        const rawMime =
          typeof body.mimeType === "string"
            ? body.mimeType.split(";")[0].trim().toLowerCase()
            : "audio/webm";
        const mimeType = ALLOWED_AUDIO_MIME_TYPES.has(rawMime) ? rawMime : "audio/webm";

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

        let response;
        try {
          response = await ttsAi.models.generateContent({
            model: "gemini-3.5-transcribe",
            contents,
          });
        } catch (primaryError: unknown) {
          const primaryStatus = (primaryError as { status?: number } | undefined)?.status;
          if (primaryStatus === 404) {
            response = await ai.models.generateContent({
              model: "gemini-4-hydrogen",
              contents,
            });
          } else {
            throw primaryError;
          }
        }

        const transcribedText = (response.text ?? "").trim();
        res.json({ text: transcribedText });
      } catch (error: unknown) {
        console.error("Gemini Transcribe API Error:", error);
        const errObj = error as { status?: number; message?: string } | undefined;
        const statusCode =
          typeof errObj?.status === "number" && errObj.status >= 400 && errObj.status < 600
            ? errObj.status
            : 500;
        const message =
          errObj?.message || "Không thể nhận diện giọng nói từ máy chủ.";
        res.status(statusCode).json({ error: message });
      }
    }
  );

  if (process.env.NODE_ENV !== "production") {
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

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, "0.0.0.0", () => {
    console.log(`Server running at http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
