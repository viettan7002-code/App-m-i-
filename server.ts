import http from "http";
import type { IncomingMessage } from "http";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import type { Request, Response } from "express";
import { GoogleGenAI, Modality } from "@google/genai";
import type { LiveServerMessage } from "@google/genai";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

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
const MAX_LIVE_AUDIO_CHUNK_BASE64 = 200_000;

// Shared Gemini client for general tasks & multimodal fallback
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Dedicated v1beta client for Gemini 3.8 TTS & Gemini 3.5 Transcribe
const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Dedicated v1beta client for Gemini Live API (BidiGenerateContent requires v1beta)
const liveAi = new GoogleGenAI({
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
    if (!process.env.GEMINI_API_KEY) {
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

    let clientClosed = false;
    let session: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;

    const sendSafe = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === 1) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    clientWs.on("close", () => {
      clientClosed = true;
      try {
        session?.close();
      } catch {
        // Ignore close errors
      }
      session = null;
    });

    clientWs.on("error", () => {
      clientClosed = true;
      try {
        session?.close();
      } catch {
        // Ignore close errors
      }
      session = null;
    });

    try {
      const liveSession = await liveAi.live.connect({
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
            if (!clientClosed) {
              sendSafe({ ready: true });
            }
          },
          onmessage: (message: LiveServerMessage) => {
            if (clientClosed) return;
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
            console.error("Gemini Live Session Error:", err);
            const msg =
              err instanceof Error
                ? err.message
                : "Kết nối AI Live gặp sự cố.";
            sendSafe({ error: msg });
          },
          onclose: () => {
            if (!clientClosed && clientWs.readyState === 1) {
              clientWs.close(1000, "Live session closed");
            }
          },
        },
      });

      if (clientClosed) {
        liveSession.close();
        return;
      }

      session = liveSession;
      sendSafe({ ready: true });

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
    } catch (error: unknown) {
      console.error("Gemini Live Connect Error:", error);
      const errObj = error as { message?: string } | undefined;
      sendSafe({
        error: errObj?.message || "Không thể kết nối với AI Live.",
      });
      if (clientWs.readyState === 1) {
        clientWs.close(1011, "Live connect failed");
      }
    }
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
