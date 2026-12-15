import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  createHistoryAudioBlob,
  MAX_HISTORY_RECORDS,
  type VoiceHistoryRecord,
} from '../utils/historyDb';

interface HistoryModalProps {
  open: boolean;
  onClose: () => void;
  items: VoiceHistoryRecord[];
  onReuseText: (text: string) => void;
  onDeleteItem: (id: string) => Promise<void> | void;
  onClearAll: () => Promise<void> | void;
}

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

const formatCreatedAt = (timestamp: number): string => {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString();
  }
};

export const HistoryModal: React.FC<HistoryModalProps> = ({
  open,
  onClose,
  items,
  onReuseText,
  onDeleteItem,
  onClearAll,
}) => {
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeObjectUrlRef = useRef<string | null>(null);

  const stopPlayback = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
      audioRef.current.load();
    }
    if (activeObjectUrlRef.current) {
      URL.revokeObjectURL(activeObjectUrlRef.current);
      activeObjectUrlRef.current = null;
    }
    setPlayingId(null);
  }, []);

  useEffect(() => {
    if (!open) {
      stopPlayback();
      setConfirmClearAll(false);
    }
  }, [open, stopPlayback]);

  useEffect(() => {
    return () => {
      stopPlayback();
    };
  }, [stopPlayback]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const handleTogglePlay = useCallback(
    (record: VoiceHistoryRecord) => {
      const audioEl = audioRef.current;
      if (!audioEl) return;

      if (playingId === record.id) {
        if (!audioEl.paused) {
          audioEl.pause();
          setPlayingId(null);
        } else {
          audioEl.play().catch(() => setPlayingId(null));
        }
        return;
      }

      stopPlayback();

      const blob = createHistoryAudioBlob(record);
      const url = URL.createObjectURL(blob);
      activeObjectUrlRef.current = url;
      audioEl.src = url;
      setPlayingId(record.id);
      audioEl.play().catch(() => {
        stopPlayback();
      });
    },
    [playingId, stopPlayback]
  );

  const handleDownloadItem = useCallback(async (record: VoiceHistoryRecord) => {
    const blob = createHistoryAudioBlob(record);
    const safeTimestamp = new Date(record.createdAt)
      .toISOString()
      .slice(0, 19)
      .replace(/[:T]/g, '-');
    const fileName = `giongnoiviet_${safeTimestamp}.wav`;

    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        const wavFile = new File([blob], fileName, { type: 'audio/wav' });
        if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [wavFile] })) {
          await navigator.share({
            files: [wavFile],
            title: fileName,
          });
          return;
        }
      } catch (err: unknown) {
        if ((err as { name?: string } | undefined)?.name === 'AbortError') {
          return;
        }
      }
    }

    let downloadHref = URL.createObjectURL(blob);
    let createdObjectUrl = true;
    const isCapacitorNative = Boolean(
      (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.()
    );
    if (isCapacitorNative) {
      try {
        const base64 = await blobToBase64(blob);
        URL.revokeObjectURL(downloadHref);
        createdObjectUrl = false;
        downloadHref = `data:audio/wav;base64,${base64}`;
      } catch {
        // Fallback to object URL
      }
    }

    const a = document.createElement('a');
    a.href = downloadHref;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    if (createdObjectUrl) {
      window.setTimeout(() => URL.revokeObjectURL(downloadHref), 1500);
    }
  }, []);

  const handleDeleteRecord = useCallback(
    async (id: string) => {
      if (playingId === id) {
        stopPlayback();
      }
      await onDeleteItem(id);
    },
    [playingId, stopPlayback, onDeleteItem]
  );

  const handleConfirmClearAll = useCallback(async () => {
    stopPlayback();
    setConfirmClearAll(false);
    await onClearAll();
  }, [stopPlayback, onClearAll]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6">
      {/* Dark Glass Backdrop */}
      <div
        className="fixed inset-0 bg-black/70 backdrop-blur-md transition-opacity"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Hidden Shared Audio Player for Instant Offline Preview */}
      <audio
        ref={audioRef}
        onEnded={stopPlayback}
        onError={stopPlayback}
        className="hidden"
      />

      {/* History Modal Window */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Lịch sử bản thu đã tạo"
        className="relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-[28px] border border-t-white/40 border-l-white/25 border-r-white/15 border-b-white/10 bg-[#091229]/95 backdrop-blur-3xl backdrop-saturate-150 shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.34),0_28px_70px_-15px_rgba(0,0,0,0.85)]"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-10 top-0 h-px bg-gradient-to-r from-transparent via-white/70 to-transparent"
        />

        {/* Modal Header */}
        <div className="flex items-center justify-between gap-4 border-b border-white/12 px-5 py-4 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] border border-t-white/40 border-white/20 bg-gradient-to-b from-sky-400/25 to-indigo-500/20 text-sky-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]">
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-bold text-white truncate">
                Lịch sử bản thu
              </h2>
              <p className="text-xs text-slate-300/80 tabular-nums truncate">
                {items.length}/{MAX_HISTORY_RECORDS} bản thu gần nhất · Lưu trực tiếp trên thiết bị
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng lịch sử bản thu"
            className="rounded-full border border-white/25 bg-white/10 hover:bg-white/20 p-2.5 text-slate-200 hover:text-white transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70"
          >
            <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>

        {/* Scrollable History List */}
        <div className="flex-1 overflow-y-auto px-5 py-4 sm:px-6 space-y-3">
          {items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center space-y-3">
              <div className="flex h-14 w-14 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] text-slate-400">
                <svg
                  className="h-7 w-7"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={1.8}
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
              </div>
              <div className="space-y-1 max-w-sm">
                <p className="text-sm font-semibold text-white">Chưa có bản thu nào</p>
                <p className="text-xs text-slate-300/80 leading-relaxed">
                  Mỗi khi bạn tạo giọng nói thành công, file âm thanh WAV và văn bản sẽ tự động được lưu tại đây để nghe lại hoặc tải về bất cứ lúc nào.
                </p>
              </div>
            </div>
          ) : (
            items.map((record) => {
              const isPlaying = playingId === record.id;
              return (
                <article
                  key={record.id}
                  className="rounded-[20px] border border-t-white/25 border-white/12 bg-white/[0.05] p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] transition-colors hover:bg-white/[0.08] space-y-3"
                >
                  {/* Unboxed Metadata Row */}
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-300/85">
                    <span className="font-mono tabular-nums text-sky-200/90">
                      {formatCreatedAt(record.createdAt)}
                    </span>
                    <span aria-hidden="true" className="text-white/30">·</span>
                    <span className="font-semibold text-white/95">{record.modeLabel}</span>
                    <span aria-hidden="true" className="text-white/30">·</span>
                    <span className="text-slate-200/90 truncate max-w-[220px]">
                      {record.voiceName}
                    </span>
                  </div>

                  {/* 2-Line Text Preview */}
                  <p className="text-sm text-slate-100/95 leading-relaxed line-clamp-2 break-words [overflow-wrap:anywhere]">
                    {record.text}
                  </p>

                  {/* Action Controls Row */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => handleTogglePlay(record)}
                      className={
                        'inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold transition-all active:scale-95 whitespace-nowrap shrink-0 ' +
                        (isPlaying
                          ? 'bg-gradient-to-b from-sky-400/85 to-indigo-600/85 text-white border border-t-white/55 border-white/25 shadow-[0_8px_20px_rgba(56,189,248,0.35)]'
                          : 'border border-t-white/35 border-white/20 bg-white/[0.1] hover:bg-white/[0.18] text-white')
                      }
                    >
                      {isPlaying ? (
                        <>
                          <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                            <path d="M5.75 3a.75.75 0 00-.75.75v12.5c0 .414.336.75.75.75h1.5a.75.75 0 00.75-.75V3.75A.75.75 0 007.25 3h-1.5zM12.75 3a.75.75 0 00-.75.75v12.5c0 .414.336.75.75.75h1.5a.75.75 0 00.75-.75V3.75a.75.75 0 00-.75-.75h-1.5z" />
                          </svg>
                          <span>Tạm dừng</span>
                        </>
                      ) : (
                        <>
                          <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                            <path d="M6.3 2.841A1.5 1.5 0 004 4.11V15.89a1.5 1.5 0 002.3 1.269l9.344-5.89a1.5 1.5 0 000-2.538L6.3 2.84z" />
                          </svg>
                          <span>Nghe thử</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleDownloadItem(record)}
                      className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-full border border-t-white/35 border-white/20 bg-white/[0.08] hover:bg-white/[0.16] px-3.5 py-2 text-xs font-semibold text-slate-100 transition-colors active:scale-95 whitespace-nowrap shrink-0"
                    >
                      <svg className="h-3.5 w-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                      </svg>
                      <span>Tải WAV</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        onReuseText(record.text);
                        onClose();
                      }}
                      className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-full border border-sky-300/35 bg-sky-500/15 hover:bg-sky-500/25 px-3.5 py-2 text-xs font-semibold text-sky-100 transition-colors active:scale-95 whitespace-nowrap shrink-0"
                    >
                      <svg className="h-3.5 w-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                      </svg>
                      <span>Dùng lại chữ</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleDeleteRecord(record.id)}
                      className="ml-auto inline-flex min-h-[40px] items-center justify-center rounded-full border border-rose-300/30 bg-rose-500/15 hover:bg-rose-500/25 px-3.5 py-2 text-xs font-semibold text-rose-200 transition-colors active:scale-95 whitespace-nowrap shrink-0"
                    >
                      Xóa
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Modal Footer */}
        {items.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/12 px-5 py-3.5 sm:px-6 bg-black/20">
            {confirmClearAll ? (
              <div className="flex flex-wrap items-center gap-2 w-full justify-between">
                <span className="text-xs font-medium text-rose-200">
                  Xóa toàn bộ {items.length} bản thu khỏi thiết bị?
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    className="min-h-[40px] rounded-full border border-white/20 bg-white/10 hover:bg-white/20 px-4 py-2 text-xs font-semibold text-slate-200 transition-colors whitespace-nowrap"
                  >
                    Hủy
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmClearAll}
                    className="min-h-[40px] rounded-full border border-rose-300/45 bg-rose-500/80 hover:bg-rose-500 px-4 py-2 text-xs font-semibold text-white transition-colors whitespace-nowrap"
                  >
                    Xác nhận xóa
                  </button>
                </div>
              </div>
            ) : (
              <>
                <span className="text-xs text-slate-300/75">
                  Tự động giữ tối đa {MAX_HISTORY_RECORDS} bản thu mới nhất
                </span>
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(true)}
                  className="min-h-[40px] rounded-full border border-rose-300/35 bg-rose-500/15 hover:bg-rose-500/25 px-4 py-2 text-xs font-semibold text-rose-200 transition-colors whitespace-nowrap shrink-0"
                >
                  Xóa tất cả lịch sử
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
