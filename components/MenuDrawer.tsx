import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  cloneVoiceProfile,
  diagnoseBackendConnection,
  getApiBaseUrl,
  setCustomApiBaseUrl,
} from '../services/geminiService';

export interface ClonedVoiceProfile {
  id: string;
  name: string;
  apiId: string;
  region?: string;
  stylePrompt: string;
  summaryVi: string;
  pitchOffset: number;
  speakingRate: number;
  createdAt: number;
}

interface MenuDrawerProps {
  open: boolean;
  onClose: () => void;
  clonedVoices: ClonedVoiceProfile[];
  activeVoiceId: string;
  onSaveClonedVoice: (voice: ClonedVoiceProfile, sampleTranscript?: string) => void;
  onSelectClonedVoice: (voice: ClonedVoiceProfile) => void;
  onDeleteClonedVoice: (id: string) => void;
  autoEmotion: boolean;
  onToggleAutoEmotion: (next: boolean) => void;
  autoDialogue: boolean;
  onToggleAutoDialogue: (next: boolean) => void;
}

const SAMPLE_READING_SCRIPT =
  'Xin chào, tôi là người dùng của ứng dụng Giọng Nói Việt. Hôm nay tôi thu âm đoạn mẫu này để hệ thống phân tích âm sắc và tạo bản sao giọng nói tự nhiên giống tôi nhất.';

const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Không thể đọc dữ liệu âm thanh.'));
    reader.readAsDataURL(blob);
  });

const formatSeconds = (total: number): string => {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
};

export const MenuDrawer: React.FC<MenuDrawerProps> = ({
  open,
  onClose,
  clonedVoices,
  activeVoiceId,
  onSaveClonedVoice,
  onSelectClonedVoice,
  onDeleteClonedVoice,
  autoEmotion,
  onToggleAutoEmotion,
  autoDialogue,
  onToggleAutoDialogue,
}) => {
  const [activeTab, setActiveTab] = useState<'clone' | 'server'>('clone');
  const [profileName, setProfileName] = useState('Giọng của tôi');
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [sampleBlob, setSampleBlob] = useState<Blob | null>(null);
  const [sampleMimeType, setSampleMimeType] = useState('audio/webm');
  const [samplePreviewUrl, setSamplePreviewUrl] = useState<string | null>(null);
  const [cloning, setCloning] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [cloneSuccess, setCloneSuccess] = useState<string | null>(null);

  const [serverUrl, setServerUrl] = useState(() => getApiBaseUrl());
  const [testingServer, setTestingServer] = useState(false);
  const [serverMsg, setServerMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const stopRecordingResources = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      if (samplePreviewUrl) {
        URL.revokeObjectURL(samplePreviewUrl);
      }
    };
  }, [samplePreviewUrl]);

  useEffect(() => {
    if (!open) {
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        recorderRef.current.stop();
      }
      stopRecordingResources();
      setIsRecording(false);
    } else {
      setServerUrl(getApiBaseUrl());
    }
  }, [open, stopRecordingResources]);

  const setSampleAudio = useCallback((blob: Blob, mime: string) => {
    setSampleBlob(blob);
    setSampleMimeType(mime);
    setSamplePreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(blob);
    });
    setCloneError(null);
    setCloneSuccess(null);
  }, []);

  const handleToggleRecordSample = async () => {
    if (cloning) return;

    if (isRecording) {
      setIsRecording(false);
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        recorderRef.current.stop();
      }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setCloneError('Thiết bị của bạn chưa hỗ trợ thu âm trực tiếp từ micro.');
      return;
    }

    setCloneError(null);
    setCloneSuccess(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
        'audio/mp4',
        'audio/aac',
      ];
      const supportedType =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? preferredTypes.find((t) => MediaRecorder.isTypeSupported(t))
          : undefined;
      const recorder = supportedType
        ? new MediaRecorder(stream, { mimeType: supportedType })
        : new MediaRecorder(stream);

      recorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        stopRecordingResources();
        const mime = recorder.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: mime });
        chunksRef.current = [];
        if (blob.size === 0) {
          setCloneError('Không thu được âm thanh. Vui lòng nói rõ hơn và thử lại.');
          return;
        }
        setSampleAudio(blob, mime);
      };

      recorder.onerror = () => {
        stopRecordingResources();
        setIsRecording(false);
        setCloneError('Đã xảy ra lỗi trong quá trình thu âm mẫu giọng.');
      };

      setRecordSeconds(0);
      setIsRecording(true);
      recorder.start();

      timerRef.current = window.setInterval(() => {
        setRecordSeconds((prev) => prev + 1);
      }, 1000);
    } catch (err: unknown) {
      stopRecordingResources();
      setIsRecording(false);
      const errName = (err as { name?: string } | undefined)?.name;
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setCloneError('Vui lòng cấp quyền micro để thu giọng nói của bạn.');
      } else {
        setCloneError('Không thể mở micro. Vui lòng kiểm tra lại quyền thiết bị.');
      }
    }
  };

  const handleUploadSample = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setCloneError('Tệp âm thanh vượt quá 10 MB. Vui lòng chọn đoạn ghi âm ngắn hơn 60 giây.');
      return;
    }
    setSampleAudio(file, file.type || 'audio/mp3');
    e.target.value = '';
  };

  const handleAnalyzeAndClone = async () => {
    if (!sampleBlob || cloning) return;

    setCloning(true);
    setCloneError(null);
    setCloneSuccess(null);

    try {
      const audioBase64 = await blobToBase64(sampleBlob);
      const cleanName = profileName.trim() || `Giọng của tôi #${clonedVoices.length + 1}`;
      const result = await cloneVoiceProfile({
        audioBase64,
        mimeType: sampleMimeType,
        profileName: cleanName,
      });

      const newVoice: ClonedVoiceProfile = {
        id: `cloned-${Date.now()}`,
        name: cleanName,
        apiId: result.baseVoice,
        region: result.region,
        stylePrompt: result.stylePrompt,
        summaryVi: result.summaryVi,
        pitchOffset: result.pitchOffset,
        speakingRate: result.speakingRate,
        createdAt: Date.now(),
      };

      onSaveClonedVoice(newVoice, result.sampleTranscript);
      setCloneSuccess(
        `Đã sao chép "${cleanName}" (${result.summaryVi}) và chọn làm giọng đọc hiện tại!`
      );
      setProfileName(`Giọng của tôi ${clonedVoices.length + 2}`);
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Không thể phân tích và sao chép giọng nói.';
      setCloneError(msg);
    } finally {
      setCloning(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label="Menu chức năng GIỌNG NÓI VIỆT"
    >
      {/* Backdrop */}
      <button
        type="button"
        aria-label="Đóng menu"
        onClick={onClose}
        className="fixed inset-0 bg-slate-950/70 backdrop-blur-md transition-opacity"
      />

      {/* Liquid Glass Slide-Over Panel */}
      <aside className="relative z-10 w-full max-w-md h-full overflow-y-auto border-l border-white/25 bg-gradient-to-b from-[#0c1631]/95 via-[#091229]/95 to-[#050814]/98 backdrop-blur-3xl backdrop-saturate-150 p-5 sm:p-6 pt-[max(1.25rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-[-20px_0_60px_rgba(0,0,0,0.65)] flex flex-col gap-5">
        {/* Top Bar */}
        <div className="flex items-center justify-between gap-3 border-b border-white/15 pb-4">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="./app-icon.png"
              alt="Logo GIỌNG NÓI VIỆT"
              className="h-10 w-10 rounded-[12px] border border-white/30 object-cover shrink-0"
            />
            <div className="min-w-0">
              <h2 className="text-base font-bold text-white truncate">Menu GIỌNG NÓI VIỆT</h2>
              <p className="text-xs text-sky-200/80 truncate">Sao chép giọng nói & cài đặt</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng menu"
            className="rounded-full border border-white/25 bg-white/10 hover:bg-white/20 p-2 text-slate-200 hover:text-white transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70"
          >
            <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>

        {/* Menu Tabs */}
        <div className="grid grid-cols-2 gap-1.5 rounded-[16px] border border-white/15 bg-black/30 p-1">
          <button
            type="button"
            onClick={() => setActiveTab('clone')}
            className={
              'rounded-[12px] px-3 py-2 text-xs font-semibold transition-all ' +
              (activeTab === 'clone'
                ? 'bg-gradient-to-b from-sky-400/70 to-indigo-500/70 text-white border border-t-white/45 border-white/20 shadow-md'
                : 'text-slate-300 hover:text-white hover:bg-white/[0.06]')
            }
          >
            Thu & Sao chép giọng
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('server')}
            className={
              'rounded-[12px] px-3 py-2 text-xs font-semibold transition-all ' +
              (activeTab === 'server'
                ? 'bg-gradient-to-b from-sky-400/70 to-indigo-500/70 text-white border border-t-white/45 border-white/20 shadow-md'
                : 'text-slate-300 hover:text-white hover:bg-white/[0.06]')
            }
          >
            Máy chủ APK (HTTPS)
          </button>
        </div>

        {activeTab === 'clone' ? (
          <div className="space-y-4">
            <div className="rounded-[20px] border border-t-white/30 border-white/15 bg-white/[0.06] p-4 space-y-3.5">
              <div>
                <h3 className="text-sm font-bold text-white">Thu giọng để sao chép giọng của bạn</h3>
                <p className="text-xs text-slate-300/85 mt-1 leading-relaxed">
                  Thu âm từ 5–20 giây (hoặc tải tệp ghi âm sẵn) để AI phân tích chất giọng, cao độ và nhịp nói riêng của bạn.
                </p>
              </div>

              <div>
                <label
                  htmlFor="clone-voice-name"
                  className="block text-xs font-semibold text-slate-200 mb-1.5"
                >
                  Tên bản sao giọng nói
                </label>
                <input
                  id="clone-voice-name"
                  type="text"
                  maxLength={50}
                  value={profileName}
                  onChange={(e) => setProfileName(e.target.value)}
                  placeholder="Ví dụ: Giọng của Tân"
                  className="w-full rounded-[14px] border border-white/25 bg-slate-950/55 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-300/60"
                />
              </div>

              <div className="rounded-[14px] border border-white/12 bg-slate-950/45 p-3">
                <div className="text-[11px] font-semibold text-sky-300 mb-1">
                  Đoạn đọc mẫu gợi ý
                </div>
                <p className="text-xs text-slate-200/90 leading-relaxed italic">
                  "{SAMPLE_READING_SCRIPT}"
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleToggleRecordSample}
                  disabled={cloning}
                  className={
                    'flex-1 inline-flex items-center justify-center gap-2 rounded-full px-4 py-2.5 text-xs font-semibold transition-all disabled:opacity-50 ' +
                    (isRecording
                      ? 'bg-gradient-to-b from-rose-500 to-red-600 text-white border border-rose-200/50 shadow-[0_8px_22px_rgba(244,63,94,0.35)]'
                      : 'bg-gradient-to-b from-sky-400/80 to-indigo-500/80 hover:from-sky-300/90 hover:to-indigo-500/90 text-white border border-t-white/50 border-white/20')
                  }
                >
                  {isRecording ? (
                    <>
                      <span className="h-2.5 w-2.5 rounded-sm bg-white animate-pulse" />
                      <span>Dừng thu · {formatSeconds(recordSeconds)}</span>
                    </>
                  ) : (
                    <>
                      <svg className="h-4 w-4 shrink-0" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                        <path d="M7 4a3 3 0 016 0v6a3 3 0 11-6 0V4z" />
                        <path d="M5.5 9.643a.75.75 0 00-1.5 0V10c0 3.06 2.29 5.585 5.25 5.954V17.5h-1.5a.75.75 0 000 1.5h4.5a.75.75 0 000-1.5h-1.5v-1.546A6.001 6.001 0 0016 10v-.357a.75.75 0 00-1.5 0V10a4.5 4.5 0 01-9 0v-.357z" />
                      </svg>
                      <span>{sampleBlob ? 'Thu lại mẫu' : 'Bắt đầu thu giọng'}</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={isRecording || cloning}
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-full border border-white/25 bg-white/[0.1] hover:bg-white/[0.18] px-3.5 py-2.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  Tải file âm thanh
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="audio/*"
                  onChange={handleUploadSample}
                  className="hidden"
                />
              </div>

              {samplePreviewUrl && (
                <div className="space-y-2.5 pt-1">
                  <div className="text-xs font-medium text-emerald-200">
                    Bản thu mẫu sẵn sàng — nghe thử trước khi sao chép:
                  </div>
                  <audio
                    src={samplePreviewUrl}
                    controls
                    className="w-full h-9 [color-scheme:dark]"
                  />
                  <button
                    type="button"
                    disabled={cloning || isRecording}
                    onClick={handleAnalyzeAndClone}
                    className="w-full rounded-full bg-gradient-to-b from-emerald-400/85 to-teal-600/90 hover:from-emerald-300/90 hover:to-teal-500/95 border border-t-emerald-100/60 border-white/20 px-4 py-2.5 text-xs sm:text-sm font-bold text-white shadow-[0_10px_28px_rgba(16,185,129,0.3)] transition-all disabled:opacity-50"
                  >
                    {cloning ? 'Đang phân tích & sao chép giọng...' : 'Phân tích & Sao chép giọng nói'}
                  </button>
                </div>
              )}

              {cloneError && (
                <p className="rounded-[12px] border border-red-400/35 bg-red-500/20 px-3 py-2.5 text-xs text-red-100 leading-relaxed break-words [overflow-wrap:anywhere]">
                  {cloneError}
                </p>
              )}

              {cloneSuccess && (
                <p className="rounded-[12px] border border-emerald-400/35 bg-emerald-500/20 px-3 py-2.5 text-xs text-emerald-100 leading-relaxed">
                  {cloneSuccess}
                </p>
              )}
            </div>

            {/* Saved Cloned Voices */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-sky-200/85">
                  Giọng nói đã sao chép ({clonedVoices.length})
                </h3>
              </div>

              {clonedVoices.length === 0 ? (
                <div className="rounded-[16px] border border-white/10 bg-white/[0.03] px-4 py-5 text-center text-xs text-slate-400">
                  Chưa có bản sao giọng nói nào. Hãy thu âm ở trên để tạo giọng đọc của riêng bạn.
                </div>
              ) : (
                <div className="space-y-2">
                  {clonedVoices.map((cv) => {
                    const isActive = cv.id === activeVoiceId;
                    return (
                      <div
                        key={cv.id}
                        className={
                          'rounded-[16px] border p-3.5 transition-all space-y-2 ' +
                          (isActive
                            ? 'border-sky-300/60 bg-sky-500/15 shadow-[0_8px_24px_rgba(56,189,248,0.2)]'
                            : 'border-white/15 bg-white/[0.05]')
                        }
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-white truncate">
                              {cv.name}
                            </div>
                            <p className="text-xs text-slate-300/85 mt-0.5 leading-snug">
                              {cv.summaryVi}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => onDeleteClonedVoice(cv.id)}
                            aria-label={`Xóa giọng ${cv.name}`}
                            className="rounded-lg border border-white/15 bg-white/5 hover:bg-rose-500/25 px-2 py-1 text-[11px] text-slate-300 hover:text-rose-100 transition-colors shrink-0"
                          >
                            Xóa
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            onSelectClonedVoice(cv);
                            onClose();
                          }}
                          className={
                            'w-full rounded-full py-1.5 text-xs font-semibold transition-colors ' +
                            (isActive
                              ? 'bg-sky-400/30 text-sky-100 border border-sky-300/40'
                              : 'bg-white/10 hover:bg-white/20 text-white border border-white/15')
                          }
                        >
                          {isActive ? 'Đang chọn giọng này' : 'Sử dụng giọng này ngay'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Voice Cloning & Speech Processing Settings */}
            <div className="rounded-[20px] border border-t-white/30 border-white/15 bg-white/[0.06] p-4 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-sky-200/85">
                  Cài đặt sao chép & xử lý giọng
                </h3>
                {!autoEmotion && !autoDialogue && (
                  <span className="text-[11px] font-semibold text-emerald-300/90">
                    Fast Mode
                  </span>
                )}
              </div>

              <div className="flex items-center justify-between gap-3 rounded-[14px] border border-white/12 bg-slate-950/45 px-3.5 py-3">
                <div className="min-w-0">
                  <div className="text-xs sm:text-sm font-semibold text-white">
                    Tự động nhận diện cảm xúc
                  </div>
                  <p className="text-[11px] text-slate-300/80 mt-0.5 leading-snug">
                    Phân tích cảm xúc theo ngữ pháp & dấu câu trước khi tạo âm thanh.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoEmotion}
                  aria-label="Tự động nhận diện cảm xúc"
                  onClick={() => onToggleAutoEmotion(!autoEmotion)}
                  className={
                    'relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70 ' +
                    (autoEmotion
                      ? 'bg-sky-500 border-sky-300/60'
                      : 'bg-slate-700/80 border-white/20')
                  }
                >
                  <span
                    className={
                      'pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition duration-200 ' +
                      (autoEmotion ? 'translate-x-5' : 'translate-x-0.5')
                    }
                  />
                </button>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-[14px] border border-white/12 bg-slate-950/45 px-3.5 py-3">
                <div className="min-w-0">
                  <div className="text-xs sm:text-sm font-semibold text-white">
                    Tự động đối thoại Nam - Nữ
                  </div>
                  <p className="text-[11px] text-slate-300/80 mt-0.5 leading-snug">
                    Tách vai Nam, Nữ, Người dẫn chuyện và tự động đổi giọng theo nhân vật.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoDialogue}
                  aria-label="Tự động đối thoại Nam - Nữ"
                  onClick={() => onToggleAutoDialogue(!autoDialogue)}
                  className={
                    'relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70 ' +
                    (autoDialogue
                      ? 'bg-sky-500 border-sky-300/60'
                      : 'bg-slate-700/80 border-white/20')
                  }
                >
                  <span
                    className={
                      'pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition duration-200 ' +
                      (autoDialogue ? 'translate-x-5' : 'translate-x-0.5')
                    }
                  />
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-[20px] border border-t-white/30 border-white/15 bg-white/[0.06] p-4 space-y-3">
            <h3 className="text-sm font-bold text-white">Địa chỉ máy chủ Backend (HTTPS)</h3>
            <p className="text-xs text-slate-300/85 leading-relaxed">
              Dùng khi chạy bản Android APK để trỏ tới máy chủ công khai (Render, Railway, Cloud Run...) đã triển khai mã nguồn <span className="font-mono text-sky-200">server.ts</span>.
            </p>
            <input
              type="url"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              placeholder="https://your-server.onrender.com"
              aria-label="URL máy chủ backend HTTPS"
              className="w-full rounded-[12px] border border-white/25 bg-slate-950/55 px-3 py-2 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-300/60"
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={testingServer}
                onClick={async () => {
                  setTestingServer(true);
                  setServerMsg(null);
                  const saved = setCustomApiBaseUrl(serverUrl);
                  setServerUrl(saved || getApiBaseUrl());
                  const diag = await diagnoseBackendConnection();
                  setTestingServer(false);
                  if (diag) {
                    setServerMsg({ ok: false, text: diag });
                  } else {
                    setServerMsg({ ok: true, text: 'Kết nối máy chủ thành công!' });
                  }
                }}
                className="flex-1 rounded-full bg-sky-500/85 hover:bg-sky-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white transition-colors"
              >
                {testingServer ? 'Đang kiểm tra...' : 'Lưu & Kiểm tra'}
              </button>
              <button
                type="button"
                disabled={testingServer}
                onClick={() => {
                  setCustomApiBaseUrl('');
                  setServerUrl(getApiBaseUrl());
                  setServerMsg(null);
                }}
                className="rounded-full border border-white/25 bg-white/10 hover:bg-white/20 px-4 py-2 text-xs font-medium text-slate-100 transition-colors"
              >
                Mặc định
              </button>
            </div>
            {serverMsg && (
              <p
                className={
                  'rounded-[12px] border px-3 py-2.5 text-xs leading-relaxed break-words [overflow-wrap:anywhere] ' +
                  (serverMsg.ok
                    ? 'border-emerald-400/35 bg-emerald-500/20 text-emerald-100'
                    : 'border-red-400/35 bg-red-500/20 text-red-100')
                }
              >
                {serverMsg.text}
              </p>
            )}
          </div>
        )}

        <div className="mt-auto pt-4 border-t border-white/12 text-center text-xs text-slate-400">
          GIỌNG NÓI VIỆT · Nhà phát triển: <span className="text-sky-200 font-semibold">Tân Nguyễn</span>
        </div>
      </aside>
    </div>
  );
};
