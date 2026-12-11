import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import {
  diagnoseBackendConnection,
  generateSpeech,
  getApiBaseUrl,
  getLiveWebSocketUrl,
  isNativeWebView,
  setCustomApiBaseUrl,
  transcribeSpeech,
} from './services/geminiService';
import {
  createWavBlob,
  decodePcm24kToFloat32,
  float32To16kPcmBase64,
} from './utils/audioUtils';

// --- Liquid Glass UI Atom Components ---

const Label: React.FC<{ children: React.ReactNode; htmlFor?: string }> = ({ children, htmlFor }) => (
  <label htmlFor={htmlFor} className="block text-xs font-semibold tracking-wide text-slate-200/90 mb-2">
    {children}
  </label>
);

const Field: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mb-4 last:mb-0">{children}</div>
);

const Select: React.FC<React.SelectHTMLAttributes<HTMLSelectElement>> = (props) => (
  <select
    {...props}
    className={
      "w-full rounded-[16px] border border-t-white/35 border-l-white/20 border-r-white/15 border-b-white/10 " +
      "bg-gradient-to-b from-white/[0.12] to-white/[0.05] backdrop-blur-xl backdrop-saturate-150 " +
      "px-4 py-2.5 text-sm text-white " +
      "shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_8px_24px_rgba(0,0,0,0.25)] " +
      "transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-sky-300/60 focus:border-sky-200/60 " +
      "[&>option]:bg-slate-900 [&>option]:text-slate-100 [&>optgroup]:bg-slate-950 [&>optgroup]:text-slate-400 " +
      (props.className ?? "")
    }
  />
);

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  loading?: boolean;
  variant?: 'primary' | 'liquid';
}

const Button: React.FC<ButtonProps> = ({ loading, variant = 'primary', className, children, ...rest }) => {
  const variantStyles =
    variant === 'primary'
      ? "bg-gradient-to-b from-sky-400/80 via-cyan-500/75 to-indigo-600/85 " +
        "hover:from-sky-300/90 hover:via-cyan-400/85 hover:to-indigo-500/90 " +
        "text-white border border-t-white/60 border-l-white/30 border-r-white/25 border-b-white/15 " +
        "shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.55),inset_0_-2px_6px_rgba(8,51,68,0.4),0_16px_36px_-6px_rgba(56,189,248,0.4)]"
      : "bg-gradient-to-b from-white/[0.16] to-white/[0.06] hover:from-white/[0.24] hover:to-white/[0.1] " +
        "text-white/95 border border-t-white/40 border-l-white/25 border-r-white/15 border-b-white/10 " +
        "shadow-[inset_0_1px_0_rgba(255,255,255,0.35),0_10px_28px_rgba(0,0,0,0.3)]";

  return (
    <button
      {...rest}
      className={
        "relative inline-flex items-center justify-center rounded-full px-6 py-3 text-sm font-semibold " +
        "backdrop-blur-2xl backdrop-saturate-150 transition-all duration-150 ease-out " +
        "hover:scale-[1.015] active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none " +
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70 whitespace-nowrap shrink-0 " +
        variantStyles +
        " " +
        (className ?? "")
      }
    >
      {loading ? (
        <>
          <svg
            className="animate-spin -ml-1 mr-2.5 h-4 w-4 text-white"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            />
          </svg>
          Đang xử lý...
        </>
      ) : (
        children
      )}
    </button>
  );
};

const LiquidCard: React.FC<{
  children: React.ReactNode;
  title?: string;
  desc?: string;
  action?: React.ReactNode;
  className?: string;
}> = ({ children, title, desc, action, className }) => (
  <section
    className={
      "relative overflow-hidden rounded-[28px] " +
      "border border-t-white/40 border-l-white/25 border-r-white/15 border-b-white/10 " +
      "bg-gradient-to-br from-white/[0.13] via-white/[0.06] to-white/[0.025] " +
      "backdrop-blur-3xl backdrop-saturate-150 p-6 " +
      "shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.36),inset_0_-1px_2px_rgba(255,255,255,0.08),0_28px_70px_-15px_rgba(0,0,0,0.65)] " +
      "flex flex-col " +
      (className ?? "")
    }
  >
    {/* Specular glass rim highlight */}
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-white/65 to-transparent"
    />
    {title && (
      <div className="mb-4 flex items-center justify-between gap-4 border-b border-white/12 pb-3.5">
        <h2 className="text-base font-semibold text-white tracking-tight">{title}</h2>
        <div className="flex items-center gap-3 shrink-0">
          {desc && <p className="text-xs font-mono tabular-nums text-sky-100/75">{desc}</p>}
          {action}
        </div>
      </div>
    )}
    <div className="flex-grow flex flex-col">{children}</div>
  </section>
);

// --- Constants & Types ---

type VoiceFilter = 'all' | 'female' | 'male' | 'child';

interface Voice {
  id: string;
  apiId: string;
  name: string;
  description: string;
  type: 'male' | 'female' | 'child' | 'special';
  pitchAdjust?: number;
}

const VOICE_FILTERS: { id: VoiceFilter; label: string }[] = [
  { id: 'all', label: 'Tất cả' },
  { id: 'female', label: 'Nữ' },
  { id: 'male', label: 'Nam' },
  { id: 'child', label: 'Trẻ em' },
];

const LANGUAGES = [
  { code: 'vi', name: 'Tiếng Việt' },
  { code: 'en', name: 'English (US)' },
  { code: 'ja', name: '日本語 (Japanese)' },
  { code: 'ko', name: '한국어 (Korean)' },
  { code: 'zh', name: '中文 (Chinese)' },
  { code: 'fr', name: 'Français (French)' },
  { code: 'de', name: 'Deutsch (German)' },
  { code: 'es', name: 'Español (Spanish)' },
  { code: 'th', name: 'ไทย (Thai)' },
  { code: 'it', name: 'Italiano (Italian)' },
  { code: 'pt', name: 'Português (Portuguese)' },
  { code: 'ru', name: 'Русский (Russian)' },
  { code: 'id', name: 'Bahasa Indonesia' },
  { code: 'hi', name: 'हिन्दी (Hindi)' },
  { code: 'ar', name: 'العربية (Arabic)' },
  { code: 'tr', name: 'Türkçe (Turkish)' },
  { code: 'nl', name: 'Nederlands (Dutch)' },
  { code: 'pl', name: 'Polski (Polish)' },
  { code: 'sv', name: 'Svenska (Swedish)' },
  { code: 'da', name: 'Dansk (Danish)' },
  { code: 'fi', name: 'Suomi (Finnish)' },
  { code: 'no', name: 'Norsk (Norwegian)' },
  { code: 'el', name: 'Ελληνικά (Greek)' },
  { code: 'cs', name: 'Čeština (Czech)' },
  { code: 'hu', name: 'Magyar (Hungarian)' },
  { code: 'ro', name: 'Română (Romanian)' },
  { code: 'uk', name: 'Українська (Ukrainian)' },
  { code: 'he', name: 'עברית (Hebrew)' },
  { code: 'ms', name: 'Bahasa Melayu (Malay)' },
  { code: 'tl', name: 'Tagalog (Filipino)' },
];

const VI_VOICES: Voice[] = [
  // GIỌNG NỮ (15 giọng)
  { id: 'vi-f1', apiId: 'Kore', name: 'Mai Linh (Hà Nội)', description: 'Giọng nữ chuẩn miền Bắc, truyền cảm.', type: 'female' },
  { id: 'vi-f2', apiId: 'Zephyr', name: 'Ngọc Lan (Sài Gòn)', description: 'Giọng nữ Review Phim chuyên nghiệp.', type: 'female' },
  { id: 'vi-f3', apiId: 'Kore', name: 'Thanh Trúc (Đà Nẵng)', description: 'Giọng nữ miền Trung nhẹ nhàng.', type: 'female' },
  { id: 'vi-f4', apiId: 'Zephyr', name: 'Tú Anh (Thuyết Minh)', description: 'Giọng nữ ấm áp cho phim bộ.', type: 'female' },
  { id: 'vi-f5', apiId: 'Kore', name: 'Bích Phương (Podcast)', description: 'Giọng nữ tâm tình, sâu lắng.', type: 'female' },
  { id: 'vi-f6', apiId: 'Zephyr', name: 'Minh Thư (Bản Tin)', description: 'Giọng nữ thời sự chính luận.', type: 'female' },
  { id: 'vi-f7', apiId: 'Kore', name: 'Hồng Ngọc (Quảng Cáo)', description: 'Giọng nữ năng động, lôi cuốn.', type: 'female' },
  { id: 'vi-f8', apiId: 'Zephyr', name: 'Khánh Ly (Kể Chuyện)', description: 'Giọng đọc truyện đêm khuya.', type: 'female' },
  { id: 'vi-f9', apiId: 'Kore', name: 'Thanh Vân (Giảng Dạy)', description: 'Giọng nữ sư phạm, rõ chữ.', type: 'female' },
  { id: 'vi-f10', apiId: 'Zephyr', name: 'Kim Ngân (Hội Thoại)', description: 'Giọng nữ tự nhiên đời thường.', type: 'female' },
  { id: 'vi-f11', apiId: 'Kore', name: 'Thu Hà (Bắc Ninh)', description: 'Giọng nữ quan họ nhẹ nhàng.', type: 'female' },
  { id: 'vi-f12', apiId: 'Zephyr', name: 'Diệu Nhi (Hài Hước)', description: 'Giọng nữ vui vẻ, tốc độ nhanh.', type: 'female' },
  { id: 'vi-f13', apiId: 'Kore', name: 'Thùy Chi (Trong Trẻo)', description: 'Giọng nữ cao, thanh thoát.', type: 'female' },
  { id: 'vi-f14', apiId: 'Zephyr', name: 'Lan Hương (Báo Chí)', description: 'Giọng nữ đọc báo, tốc độ vừa.', type: 'female' },
  { id: 'vi-f15', apiId: 'Kore', name: 'Phương Thảo (Y tế)', description: 'Giọng nữ điềm tĩnh, an tâm.', type: 'female' },

  // GIỌNG NAM (15 giọng)
  { id: 'vi-m1', apiId: 'Charon', name: 'Hùng Cường (Lực Lưỡng)', description: 'Giọng nam mạnh mẽ, uy lực, trầm dày.', type: 'male' },
  { id: 'vi-m2', apiId: 'Puck', name: 'Minh Quang (Review)', description: 'Giọng nam Review Phim triệu view.', type: 'male' },
  { id: 'vi-m3', apiId: 'Fenrir', name: 'Hoàng Dũng (Trầm Ấm)', description: 'Giọng nam kể chuyện, tâm sự.', type: 'male' },
  { id: 'vi-m4', apiId: 'Puck', name: 'Quốc Anh (Thuyết Minh)', description: 'Giọng nam kể chuyện phim hành động.', type: 'male' },
  { id: 'vi-m5', apiId: 'Charon', name: 'Đức Thành (Thời Sự)', description: 'Giọng nam biên tập viên đài truyền hình.', type: 'male' },
  { id: 'vi-m6', apiId: 'Fenrir', name: 'Văn Nam (Hào Sảng)', description: 'Giọng nam quảng cáo, năng lượng.', type: 'male' },
  { id: 'vi-m7', apiId: 'Puck', name: 'Thanh Sơn (Giảng Viên)', description: 'Giọng nam đĩnh đạc, dễ hiểu.', type: 'male' },
  { id: 'vi-m8', apiId: 'Charon', name: 'Hữu Phước (Thể Thao)', description: 'Giọng bình luận viên bóng đá.', type: 'male' },
  { id: 'vi-m9', apiId: 'Fenrir', name: 'Mạnh Tùng (Podcast)', description: 'Giọng nam sâu sắc cho podcast.', type: 'male' },
  { id: 'vi-m10', apiId: 'Puck', name: 'Gia Huy (Thanh Niên)', description: 'Giọng nam trẻ trung, hiện đại.', type: 'male' },
  { id: 'vi-m11', apiId: 'Charon', name: 'Trọng Hiếu (Kinh Doanh)', description: 'Giọng nam chuyên nghiệp, uy tín.', type: 'male' },
  { id: 'vi-m12', apiId: 'Fenrir', name: 'Quang Thắng (Hài Hước)', description: 'Giọng nam dí dỏm, nhấn nhá.', type: 'male' },
  { id: 'vi-m13', apiId: 'Puck', name: 'Duy Mạnh (Mạnh Mẽ)', description: 'Giọng nam cá tính, quyết liệt.', type: 'male' },
  { id: 'vi-m14', apiId: 'Charon', name: 'Tiến Dũng (Khoa Học)', description: 'Giọng nam đọc tài liệu, chậm rãi.', type: 'male' },
  { id: 'vi-m15', apiId: 'Fenrir', name: 'Bảo Long (Du Lịch)', description: 'Giọng nam cảm hứng, tự do.', type: 'male' },

  // GIỌNG TRẺ EM (10 giọng - Tối ưu Pitch cực chuẩn)
  { id: 'vi-c1', apiId: 'Zephyr', name: 'Bé Bún (Gái Bắc)', description: 'Giọng bé gái miền Bắc hồn nhiên.', type: 'child', pitchAdjust: 8 },
  { id: 'vi-c2', apiId: 'Puck', name: 'Bé Bo (Trai Bắc)', description: 'Giọng bé trai miền Bắc lém lỉnh.', type: 'child', pitchAdjust: 7 },
  { id: 'vi-c3', apiId: 'Kore', name: 'Bé Na (Gái Nam)', description: 'Giọng bé gái miền Nam ngọt ngào.', type: 'child', pitchAdjust: 8 },
  { id: 'vi-c4', apiId: 'Puck', name: 'Bé Tèo (Trai Nam)', description: 'Giọng bé trai miền Nam ngây ngô.', type: 'child', pitchAdjust: 7 },
  { id: 'vi-c5', apiId: 'Zephyr', name: 'Bé Mầm (Gái Trung)', description: 'Giọng bé gái miền Trung đáng yêu.', type: 'child', pitchAdjust: 9 },
  { id: 'vi-c6', apiId: 'Puck', name: 'Bé Sóc (Trai Trung)', description: 'Giọng bé trai miền Trung hoạt bát.', type: 'child', pitchAdjust: 8 },
  { id: 'vi-c7', apiId: 'Kore', name: 'Bé Dâu (Gái Nhỏ)', description: 'Giọng bé gái 4-5 tuổi.', type: 'child', pitchAdjust: 10 },
  { id: 'vi-c8', apiId: 'Puck', name: 'Bé Gấu (Trai Nhỏ)', description: 'Giọng bé trai 4-5 tuổi.', type: 'child', pitchAdjust: 9 },
  { id: 'vi-c9', apiId: 'Zephyr', name: 'Bé Su (Hoạt Hình)', description: 'Giọng nhân vật hoạt hình nhí.', type: 'child', pitchAdjust: 11 },
  { id: 'vi-c10', apiId: 'Puck', name: 'Bé Bi (Kể Chuyện)', description: 'Giọng bé kể chuyện cổ tích.', type: 'child', pitchAdjust: 7.5 },
];

const getVoicesForLanguage = (lang: string): Voice[] => {
  if (lang === 'vi') return VI_VOICES;

  const prefix = `(${lang.toUpperCase()}) `;
  return [
    { id: `${lang}-f1`, apiId: 'Kore', name: `${prefix}Female 1`, description: 'Professional female voice.', type: 'female' },
    { id: `${lang}-f2`, apiId: 'Zephyr', name: `${prefix}Female 2`, description: 'Friendly female voice.', type: 'female' },
    { id: `${lang}-m1`, apiId: 'Charon', name: `${prefix}Male 1`, description: 'Deep male voice.', type: 'male' },
    { id: `${lang}-m2`, apiId: 'Puck', name: `${prefix}Male 2`, description: 'Energetic male voice.', type: 'male' },
    { id: `${lang}-c1`, apiId: 'Zephyr', name: `${prefix}Child 1`, description: 'Child voice.', type: 'child', pitchAdjust: 8 },
  ];
};

const SCENARIOS = [
  {
    name: 'Hùng Cường (Mạnh mẽ)',
    text: 'CHÀO MỪNG QUÝ VỊ ĐÃ QUAY TRỞ LẠI! Đây là đấu trường rực lửa nhất năm 2024. Hãy chuẩn bị sẵn sàng cho những màn trình diễn đỉnh cao sắp tới!',
  },
  {
    name: 'Review Phim',
    text: 'Tập phim hôm nay bắt đầu với một khung cảnh đầy u ám. Nhân vật chính bước ra từ bóng tối, đôi mắt anh ta chứa đầy sự hận thù. Liệu bí mật nào đang chờ đón chúng ta phía trước?',
  },
  {
    name: 'Kể chuyện bé Bún',
    text: 'Ngày xửa ngày xưa, có một bé thỏ tên là Bún. Bún có bộ lông trắng muốt như bông tuyết và hai cái tai dài lúc nào cũng vểnh lên nghe ngóng...',
  },
  {
    name: 'Tin tức thể thao',
    text: 'Kết thúc hiệp thi đấu thứ nhất, đội tuyển Việt Nam đang tạm dẫn trước với tỉ số một không. Bàn thắng duy nhất được ghi do công của tiền đạo mang áo số chín.',
  },
];

const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Không thể đọc dữ liệu ghi âm.'));
    reader.readAsDataURL(blob);
  });

const formatDuration = (totalSeconds: number): string => {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
};

const getAudioContextClass = (): typeof AudioContext | undefined => {
  if (typeof window === 'undefined') return undefined;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
};

const createAudioContext = (preferredSampleRate: number): AudioContext => {
  const AudioCtx = getAudioContextClass();
  if (!AudioCtx) {
    throw new Error('Thiết bị chưa hỗ trợ Web Audio API.');
  }
  try {
    return new AudioCtx({ sampleRate: preferredSampleRate });
  } catch {
    return new AudioCtx();
  }
};

export default function App() {
  const [text, setText] = useState('');
  const [language, setLanguage] = useState('vi');
  const [voiceFilter, setVoiceFilter] = useState<VoiceFilter>('all');
  const [voiceId, setVoiceId] = useState<string>('vi-f1');
  const [speed, setSpeed] = useState(1.0);
  const [pitch, setPitch] = useState(0);
  const [isSSML] = useState(false);
  const [loading, setLoading] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [liveStatus, setLiveStatus] = useState<'idle' | 'connecting' | 'active'>('idle');
  const [liveMuted, setLiveMuted] = useState(false);
  const [liveSeconds, setLiveSeconds] = useState(0);
  const [liveSpeaking, setLiveSpeaking] = useState(false);
  const [liveUserText, setLiveUserText] = useState('');
  const [liveModelText, setLiveModelText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [showServerConfig, setShowServerConfig] = useState(false);
  const [serverUrlInput, setServerUrlInput] = useState(() => getApiBaseUrl());
  const [testingServerUrl, setTestingServerUrl] = useState(false);
  const [serverStatusMsg, setServerStatusMsg] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioBlobRef = useRef<Blob | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);

  const liveWsRef = useRef<WebSocket | null>(null);
  const liveStreamRef = useRef<MediaStream | null>(null);
  const liveInputCtxRef = useRef<AudioContext | null>(null);
  const liveOutputCtxRef = useRef<AudioContext | null>(null);
  const liveProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const liveSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const liveZeroGainRef = useRef<GainNode | null>(null);
  const liveNextStartTimeRef = useRef<number>(0);
  const liveActiveSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const liveTimerRef = useRef<number | null>(null);
  const liveMutedRef = useRef<boolean>(false);
  const liveTurnDoneRef = useRef<boolean>(false);

  useEffect(() => {
    liveMutedRef.current = liveMuted;
  }, [liveMuted]);

  useEffect(() => {
    return () => {
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl);
      }
    };
  }, [audioUrl]);

  const stopQueuedLivePlayback = useCallback(() => {
    for (const src of liveActiveSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // Ignore already stopped buffer source
      }
    }
    liveActiveSourcesRef.current = [];
    liveNextStartTimeRef.current = 0;
    setLiveSpeaking(false);
  }, []);

  const stopLiveSession = useCallback(() => {
    if (liveTimerRef.current !== null) {
      window.clearInterval(liveTimerRef.current);
      liveTimerRef.current = null;
    }

    stopQueuedLivePlayback();

    if (liveProcessorRef.current) {
      liveProcessorRef.current.onaudioprocess = null;
      try {
        liveProcessorRef.current.disconnect();
      } catch {
        // Ignore disconnect error
      }
      liveProcessorRef.current = null;
    }

    if (liveSourceRef.current) {
      try {
        liveSourceRef.current.disconnect();
      } catch {
        // Ignore disconnect error
      }
      liveSourceRef.current = null;
    }

    if (liveZeroGainRef.current) {
      try {
        liveZeroGainRef.current.disconnect();
      } catch {
        // Ignore disconnect error
      }
      liveZeroGainRef.current = null;
    }

    liveStreamRef.current?.getTracks().forEach((track) => track.stop());
    liveStreamRef.current = null;

    if (liveInputCtxRef.current) {
      liveInputCtxRef.current.close().catch(() => {});
      liveInputCtxRef.current = null;
    }

    if (liveOutputCtxRef.current) {
      liveOutputCtxRef.current.close().catch(() => {});
      liveOutputCtxRef.current = null;
    }

    if (liveWsRef.current) {
      const ws = liveWsRef.current;
      liveWsRef.current = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'User ended AI Live session');
      }
    }

    setLiveStatus('idle');
    setLiveMuted(false);
    setLiveSeconds(0);
    setLiveSpeaking(false);
  }, [stopQueuedLivePlayback]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current);
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      stopLiveSession();
    };
  }, [stopLiveSession]);

  const currentVoices = useMemo(() => getVoicesForLanguage(language), [language]);
  const filteredVoices = useMemo(
    () =>
      voiceFilter === 'all'
        ? currentVoices
        : currentVoices.filter((v) => v.type === voiceFilter),
    [currentVoices, voiceFilter]
  );

  const selectedVoice = useMemo(
    () =>
      filteredVoices.find((v) => v.id === voiceId) ||
      currentVoices.find((v) => v.id === voiceId) ||
      filteredVoices[0] ||
      currentVoices[0],
    [voiceId, filteredVoices, currentVoices]
  );

  const handleFilterChange = (nextFilter: VoiceFilter) => {
    setVoiceFilter(nextFilter);
    const nextList =
      nextFilter === 'all'
        ? currentVoices
        : currentVoices.filter((v) => v.type === nextFilter);
    if (nextList.length > 0 && !nextList.some((v) => v.id === voiceId)) {
      setVoiceId(nextList[0].id);
    }
  };

  const handleSynthesize = useCallback(async () => {
    if (!text.trim()) {
      setError('Vui lòng nhập văn bản cần chuyển đổi.');
      return;
    }

    setError(null);
    setLoading(true);
    audioBlobRef.current = null;
    setAudioUrl(null);

    try {
      let finalPitch = pitch;
      let finalSpeed = speed;

      if (selectedVoice.type === 'child') {
        finalPitch = (selectedVoice.pitchAdjust || 8) + pitch * 0.5;
        finalSpeed = speed * 1.08;
      }

      const base64Audio = await generateSpeech({
        text,
        voiceId: selectedVoice.apiId,
        speed: isSSML ? 1.0 : finalSpeed,
        pitch: isSSML ? 0 : finalPitch,
        isSSML,
      });
      const wavBlob = createWavBlob(base64Audio);
      audioBlobRef.current = wavBlob;
      const url = URL.createObjectURL(wavBlob);
      setAudioUrl(url);

      setTimeout(() => {
        audioRef.current?.play().catch(console.error);
      }, 100);
    } catch (e: unknown) {
      console.error(e);
      const errMsg = e instanceof Error ? e.message : 'Đã có lỗi xảy ra khi tạo giọng nói.';
      setError(errMsg);
    } finally {
      setLoading(false);
    }
  }, [text, selectedVoice, speed, pitch, isSSML]);

  const handleDownload = useCallback(async () => {
    if (!audioUrl) return;
    const fileName = `studio_tts_${voiceId}.wav`;
    const blob = audioBlobRef.current;

    if (blob && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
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

    let downloadHref = audioUrl;
    const isCapacitorNative = Boolean(
      (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.()
    );
    if (blob && isCapacitorNative) {
      try {
        const base64 = await blobToBase64(blob);
        downloadHref = `data:audio/wav;base64,${base64}`;
      } catch {
        downloadHref = audioUrl;
      }
    }

    const a = document.createElement('a');
    a.href = downloadHref;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }, [audioUrl, voiceId]);

  const stopRecordingCleanup = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
  }, []);

  const handleToggleMic = useCallback(async () => {
    if (transcribing) return;

    if (isRecording) {
      setIsRecording(false);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Trình duyệt của bạn chưa hỗ trợ ghi âm từ micro.');
      return;
    }

    setError(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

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

      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      recorder.onstop = async () => {
        stopRecordingCleanup();
        const mimeType = recorder.mimeType || 'audio/webm';
        const audioBlob = new Blob(audioChunksRef.current, { type: mimeType });
        audioChunksRef.current = [];

        if (audioBlob.size === 0) {
          setError('Không thu được âm thanh. Vui lòng thử nói lại.');
          return;
        }

        setTranscribing(true);
        try {
          const audioBase64 = await blobToBase64(audioBlob);
          const recognized = await transcribeSpeech({
            audioBase64,
            mimeType,
            language,
          });

          if (!recognized) {
            setError('Không nhận diện được lời nói trong đoạn ghi âm.');
            return;
          }

          setText((prev) => (prev.trim() ? `${prev.trimEnd()} ${recognized}` : recognized));
        } catch (err: unknown) {
          console.error(err);
          const msg =
            err instanceof Error ? err.message : 'Đã có lỗi khi nhận diện giọng nói.';
          setError(msg);
        } finally {
          setTranscribing(false);
        }
      };

      recorder.onerror = () => {
        stopRecordingCleanup();
        setIsRecording(false);
        setError('Đã xảy ra lỗi khi ghi âm từ micro.');
      };

      setRecordingSeconds(0);
      setIsRecording(true);
      recorder.start();

      timerRef.current = window.setInterval(() => {
        setRecordingSeconds((prev) => prev + 1);
      }, 1000);
    } catch (err: unknown) {
      stopRecordingCleanup();
      setIsRecording(false);
      const errName = (err as { name?: string } | undefined)?.name;
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setError('Vui lòng cấp quyền truy cập micro để nhập liệu bằng giọng nói.');
      } else if (errName === 'NotFoundError') {
        setError('Không tìm thấy thiết bị micro trên máy của bạn.');
      } else {
        setError('Không thể khởi động micro. Vui lòng kiểm tra lại thiết bị.');
      }
    }
  }, [isRecording, transcribing, language, stopRecordingCleanup]);

  const playLivePcmChunk = useCallback((base64Pcm: string) => {
    const ctx = liveOutputCtxRef.current;
    if (!ctx) return;

    const float32 = decodePcm24kToFloat32(base64Pcm);
    if (float32.length === 0) return;

    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const startTime = Math.max(ctx.currentTime, liveNextStartTimeRef.current);
    source.start(startTime);
    liveNextStartTimeRef.current = startTime + buffer.duration;
    liveActiveSourcesRef.current.push(source);
    setLiveSpeaking(true);

    source.onended = () => {
      liveActiveSourcesRef.current = liveActiveSourcesRef.current.filter((s) => s !== source);
      if (liveActiveSourcesRef.current.length === 0) {
        setLiveSpeaking(false);
      }
    };
  }, []);

  const handleToggleLive = useCallback(async () => {
    if (liveStatus !== 'idle') {
      stopLiveSession();
      return;
    }

    if (isRecording || transcribing) {
      setError('Vui lòng dừng ghi âm nhập văn bản trước khi gọi AI Live.');
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || !getAudioContextClass()) {
      setError('Trình duyệt của bạn chưa hỗ trợ trò chuyện âm thanh trực tiếp.');
      return;
    }

    setError(null);
    setLiveUserText('');
    setLiveModelText('');
    setLiveMuted(false);
    liveMutedRef.current = false;
    liveTurnDoneRef.current = false;
    setLiveSeconds(0);
    setLiveStatus('connecting');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      liveStreamRef.current = stream;

      const inputCtx = createAudioContext(16000);
      const outputCtx = createAudioContext(24000);
      await inputCtx.resume();
      await outputCtx.resume();
      liveInputCtxRef.current = inputCtx;
      liveOutputCtxRef.current = outputCtx;

      const ws = new WebSocket(getLiveWebSocketUrl(selectedVoice.apiId || 'Zephyr'));
      liveWsRef.current = ws;

      let micWired = false;
      let liveReady = false;
      let liveErrorReported = false;
      const wireMicrophone = () => {
        if (micWired || !liveInputCtxRef.current || !liveStreamRef.current) return;
        micWired = true;

        const source = inputCtx.createMediaStreamSource(stream);
        const processor = inputCtx.createScriptProcessor(4096, 1, 1);
        const zeroGain = inputCtx.createGain();
        zeroGain.gain.value = 0;

        liveSourceRef.current = source;
        liveProcessorRef.current = processor;
        liveZeroGainRef.current = zeroGain;

        source.connect(processor);
        processor.connect(zeroGain);
        zeroGain.connect(inputCtx.destination);

        processor.onaudioprocess = (event) => {
          if (liveMutedRef.current) return;
          const activeWs = liveWsRef.current;
          if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;

          const inputData = event.inputBuffer.getChannelData(0);
          const base64Pcm = float32To16kPcmBase64(inputData, inputCtx.sampleRate);
          activeWs.send(JSON.stringify({ audio: base64Pcm }));
        };
      };

      ws.onmessage = (event) => {
        let msg: {
          ready?: boolean;
          audio?: string;
          interrupted?: boolean;
          inputTranscript?: string;
          outputTranscript?: string;
          turnComplete?: boolean;
          error?: string;
        } | null = null;

        try {
          msg = JSON.parse(event.data as string);
        } catch {
          return;
        }

        if (!msg) return;

        if (msg.error) {
          liveErrorReported = true;
          setError(msg.error);
          stopLiveSession();
          return;
        }

        if (msg.ready) {
          liveReady = true;
          setLiveStatus('active');
          wireMicrophone();
          if (liveTimerRef.current === null) {
            liveTimerRef.current = window.setInterval(() => {
              setLiveSeconds((prev) => prev + 1);
            }, 1000);
          }
        }

        if (msg.inputTranscript) {
          const textChunk = msg.inputTranscript;
          if (liveTurnDoneRef.current) {
            liveTurnDoneRef.current = false;
            setLiveUserText(textChunk);
            setLiveModelText('');
          } else {
            setLiveUserText((prev) => (prev ? `${prev} ${textChunk}` : textChunk));
          }
        }

        if (msg.outputTranscript) {
          const outChunk = msg.outputTranscript;
          if (liveTurnDoneRef.current) {
            liveTurnDoneRef.current = false;
            setLiveModelText(outChunk);
          } else {
            setLiveModelText((prev) => (prev ? `${prev}${outChunk}` : outChunk));
          }
        }

        if (msg.interrupted) {
          stopQueuedLivePlayback();
        }

        if (msg.audio) {
          playLivePcmChunk(msg.audio);
        }

        if (msg.turnComplete) {
          liveTurnDoneRef.current = true;
        }
      };

      ws.onerror = () => {
        if (liveErrorReported) return;
        liveErrorReported = true;
        stopLiveSession();
        void diagnoseBackendConnection().then((diag) => {
          setError(diag || 'Không thể duy trì kết nối AI Live. Vui lòng thử lại.');
        });
      };

      ws.onclose = () => {
        if (liveWsRef.current === ws) {
          const closedBeforeReady = !liveReady && !liveErrorReported;
          stopLiveSession();
          if (closedBeforeReady) {
            liveErrorReported = true;
            void diagnoseBackendConnection().then((diag) => {
              setError(diag || 'Không thể duy trì kết nối AI Live. Vui lòng thử lại.');
            });
          }
        }
      };
    } catch (err: unknown) {
      stopLiveSession();
      const errName = (err as { name?: string } | undefined)?.name;
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setError('Vui lòng cấp quyền micro để trò chuyện rảnh tay với AI Live.');
      } else if (errName === 'NotFoundError') {
        setError('Không tìm thấy thiết bị micro trên máy của bạn.');
      } else if (err instanceof Error && err.message.includes('VITE_API_BASE_URL')) {
        setError(err.message);
      } else {
        setError('Không thể khởi tạo phiên AI Live. Vui lòng thử lại.');
      }
    }
  }, [
    liveStatus,
    isRecording,
    transcribing,
    selectedVoice.apiId,
    stopLiveSession,
    stopQueuedLivePlayback,
    playLivePcmChunk,
  ]);

  const handleToggleLiveMute = useCallback(() => {
    setLiveMuted((prev) => {
      const next = !prev;
      liveMutedRef.current = next;
      return next;
    });
  }, []);

  const handleLanguageChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const newLang = e.target.value;
    setLanguage(newLang);
    setVoiceFilter('all');
    const voices = getVoicesForLanguage(newLang);
    setVoiceId(voices[0].id);
  };

  return (
    <div className="relative min-h-screen overflow-x-hidden bg-[#050814] text-slate-100 font-sans [color-scheme:dark]">
      {/* Fluid Refractive Caustic Backdrop for Liquid Glass */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden="true">
        <div className="absolute -top-44 -left-32 h-[560px] w-[560px] rounded-full bg-cyan-400/25 blur-[130px] animate-liquid-a motion-reduce:animate-none" />
        <div className="absolute top-[12%] right-[-10%] h-[620px] w-[620px] rounded-full bg-indigo-500/25 blur-[145px] animate-liquid-b motion-reduce:animate-none" />
        <div className="absolute bottom-[-18%] left-[22%] h-[540px] w-[540px] rounded-full bg-sky-400/20 blur-[140px] animate-liquid-a motion-reduce:animate-none" />
        <div className="absolute top-[48%] left-[8%] h-[360px] w-[360px] rounded-full bg-teal-300/15 blur-[120px] animate-liquid-b motion-reduce:animate-none" />
      </div>

      <div className="relative z-10 mx-auto max-w-7xl px-4 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))] sm:px-6 lg:px-8 space-y-6">
        {/* Liquid Glass Header Shell */}
        <header className="relative overflow-hidden rounded-[32px] border border-t-white/45 border-l-white/25 border-r-white/15 border-b-white/10 bg-gradient-to-br from-white/[0.14] via-white/[0.06] to-white/[0.02] backdrop-blur-3xl backdrop-saturate-150 px-6 py-7 sm:px-10 shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.42),0_28px_70px_-15px_rgba(0,0,0,0.6)] text-center space-y-3">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-white/75 to-transparent"
          />
          <div className="flex justify-center">
            <div className="rounded-[22px] border border-t-white/50 border-white/20 bg-white/10 p-1.5 shadow-[0_14px_34px_rgba(14,165,233,0.35)]">
              <img
                src="./app-icon.png"
                alt="Biểu tượng ứng dụng GIỌNG NÓI VIỆT"
                className="h-16 w-16 sm:h-20 sm:w-20 rounded-[16px] object-cover"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 text-xs font-medium text-sky-100/85">
            <span>Ứng dụng tạo giọng nói cho người Việt</span>
            <span aria-hidden="true" className="text-white/35">·</span>
            <span className="tabular-nums">40 Giọng Việt</span>
            <span aria-hidden="true" className="text-white/35">·</span>
            <span className="tabular-nums">30 Ngôn Ngữ</span>
            <span aria-hidden="true" className="text-white/35">·</span>
            <span className="font-mono tabular-nums">24 kHz WAV</span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-bold tracking-tight text-white [text-wrap:balance] drop-shadow-[0_2px_14px_rgba(0,0,0,0.35)]">
            GIỌNG NÓI VIỆT
          </h1>
          <p className="text-sm sm:text-base text-slate-200/85 max-w-2xl mx-auto leading-relaxed">
            Ứng dụng tạo giọng nói cho người Việt — tổng hợp giọng nói tự nhiên đa sắc thái cho review phim, kể chuyện, bản tin và hội thoại.
          </p>
        </header>

        {/* Main 2-Column Liquid Glass Workspace */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
          {/* Left Configuration Column */}
          <div className="lg:col-span-4 flex flex-col gap-6">
            <LiquidCard title="Cấu hình nhân vật" desc="Ngôn ngữ & âm sắc">
              <Field>
                <Label htmlFor="lang-select">Quốc gia</Label>
                <Select id="lang-select" value={language} onChange={handleLanguageChange}>
                  {LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.name}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field>
                <Label>Nhóm giọng</Label>
                <div
                  role="tablist"
                  aria-label="Lọc theo nhóm giọng đọc"
                  className="grid grid-cols-4 gap-1 rounded-[16px] border border-white/15 bg-black/25 p-1 shadow-[inset_0_2px_6px_rgba(0,0,0,0.4)]"
                >
                  {VOICE_FILTERS.map((f) => {
                    const active = voiceFilter === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => handleFilterChange(f.id)}
                        className={
                          "rounded-[12px] px-2 py-1.5 text-xs font-semibold transition-all duration-150 whitespace-nowrap shrink-0 " +
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60 " +
                          (active
                            ? "bg-gradient-to-b from-white/30 to-white/12 text-white border border-t-white/45 border-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_4px_14px_rgba(0,0,0,0.3)]"
                            : "text-slate-300/80 hover:text-white hover:bg-white/[0.06]")
                        }
                      >
                        {f.label}
                      </button>
                    );
                  })}
                </div>
              </Field>

              <Field>
                <Label htmlFor="voice-select">
                  Giọng đọc chuyên nghiệp ({filteredVoices.length})
                </Label>
                <Select
                  id="voice-select"
                  value={selectedVoice.id}
                  onChange={(e) => setVoiceId(e.target.value)}
                  className="font-medium"
                >
                  {voiceFilter === 'all' ? (
                    <>
                      <optgroup label="Giọng Trẻ Em (Chuẩn AI Pitch)">
                        {currentVoices
                          .filter((v) => v.type === 'child')
                          .map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.name}
                            </option>
                          ))}
                      </optgroup>
                      <optgroup label="Giọng Nữ Chuyên Nghiệp">
                        {currentVoices
                          .filter((v) => v.type === 'female')
                          .map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.name}
                            </option>
                          ))}
                      </optgroup>
                      <optgroup label="Giọng Nam Chuyên Nghiệp">
                        {currentVoices
                          .filter((v) => v.type === 'male')
                          .map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.name}
                            </option>
                          ))}
                      </optgroup>
                    </>
                  ) : (
                    filteredVoices.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))
                  )}
                </Select>

                {selectedVoice && (
                  <div className="mt-3 rounded-[16px] border border-t-white/25 border-white/10 bg-white/[0.06] backdrop-blur-xl px-4 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]">
                    <div className="text-[11px] font-semibold tracking-wide text-sky-300 mb-1">
                      Phong cách phù hợp
                    </div>
                    <p className="text-sm text-slate-100/95 leading-snug">
                      {selectedVoice.description}
                    </p>
                  </div>
                )}
              </Field>

              <div className="grid grid-cols-2 gap-4 pt-3.5 border-t border-white/12 mt-2">
                <Field>
                  <Label htmlFor="speed-range">
                    Tốc độ:{' '}
                    <span className="font-mono tabular-nums text-sky-300">
                      {speed.toFixed(1)}x
                    </span>
                  </Label>
                  <input
                    id="speed-range"
                    type="range"
                    min={0.5}
                    max={2}
                    step={0.1}
                    value={speed}
                    onChange={(e) => setSpeed(parseFloat(e.target.value))}
                    className="w-full h-2 rounded-full bg-white/15 accent-sky-400 cursor-pointer"
                  />
                </Field>
                <Field>
                  <Label htmlFor="pitch-range">
                    Cao độ:{' '}
                    <span className="font-mono tabular-nums text-sky-300">
                      {pitch > 0 ? `+${pitch}` : pitch}
                    </span>
                  </Label>
                  <input
                    id="pitch-range"
                    type="range"
                    min={-10}
                    max={10}
                    step={1}
                    value={pitch}
                    onChange={(e) => setPitch(parseInt(e.target.value, 10))}
                    className="w-full h-2 rounded-full bg-white/15 accent-sky-400 cursor-pointer"
                  />
                </Field>
              </div>
            </LiquidCard>

            <LiquidCard title="Kịch bản mẫu" desc="Chọn nhanh">
              <div className="grid grid-cols-1 gap-2.5">
                {SCENARIOS.map((p) => (
                  <button
                    key={p.name}
                    type="button"
                    onClick={() => setText(p.text)}
                    className="w-full text-left p-3.5 rounded-[18px] border border-t-white/25 border-white/12 bg-gradient-to-br from-white/[0.09] to-white/[0.03] hover:from-white/[0.16] hover:to-white/[0.06] hover:border-t-white/45 transition-all duration-150 shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60"
                  >
                    <div className="font-semibold text-xs text-sky-300 mb-1">
                      {p.name}
                    </div>
                    <div className="text-xs text-slate-200/80 line-clamp-2 leading-relaxed">
                      "{p.text}"
                    </div>
                  </button>
                ))}
              </div>
            </LiquidCard>
          </div>

          {/* Right Editor & Playback Column */}
          <div className="lg:col-span-8 flex flex-col gap-6">
            <LiquidCard
              title="Soạn thảo nội dung"
              desc={`${text.length} ký tự`}
              action={
                text.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setText('')}
                    className="text-xs font-medium text-slate-300 hover:text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60 rounded px-1.5 py-0.5"
                  >
                    Xóa
                  </button>
                ) : null
              }
              className="flex-grow"
            >
              <textarea
                aria-label="Nội dung văn bản cần chuyển đổi thành giọng nói"
                className="w-full flex-grow min-h-[360px] lg:min-h-[410px] resize-none rounded-[20px] border border-t-white/20 border-white/12 bg-slate-950/35 backdrop-blur-xl p-6 text-base sm:text-lg leading-relaxed text-white placeholder:text-slate-300/55 shadow-[inset_0_3px_18px_rgba(0,0,0,0.42),inset_0_-1px_0_rgba(255,255,255,0.12)] outline-none transition-all duration-150 focus:ring-2 focus:ring-sky-300/50 focus:border-sky-200/50"
                placeholder="Nhập nội dung kịch bản phim, tin tức hoặc lời kể chuyện tại đây..."
                value={text}
                onChange={(e) => setText(e.target.value)}
              />

              {/* Liquid Glass Voice Dictation & AI Live Bar */}
              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleToggleMic}
                    disabled={transcribing || liveStatus !== 'idle'}
                    aria-pressed={isRecording}
                    className={
                      "inline-flex items-center gap-2.5 rounded-full px-4 py-2.5 text-xs sm:text-sm font-semibold " +
                      "backdrop-blur-2xl backdrop-saturate-150 transition-all duration-150 " +
                      "hover:scale-[1.015] active:scale-[0.98] disabled:opacity-45 disabled:pointer-events-none " +
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70 whitespace-nowrap shrink-0 " +
                      (isRecording
                        ? "bg-gradient-to-b from-rose-500/80 to-red-600/85 text-white border border-t-rose-200/60 border-rose-300/35 shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.45),0_10px_28px_rgba(244,63,94,0.35)]"
                        : "bg-gradient-to-b from-white/[0.15] to-white/[0.05] hover:from-white/[0.22] hover:to-white/[0.09] text-white/95 border border-t-white/40 border-l-white/25 border-r-white/15 border-b-white/10 shadow-[inset_0_1px_0_rgba(255,255,255,0.32),0_8px_22px_rgba(0,0,0,0.28)]")
                    }
                  >
                    {transcribing ? (
                      <>
                        <svg
                          className="animate-spin h-4 w-4 text-sky-200 shrink-0"
                          xmlns="http://www.w3.org/2000/svg"
                          fill="none"
                          viewBox="0 0 24 24"
                          aria-hidden="true"
                        >
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path
                            className="opacity-75"
                            fill="currentColor"
                            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                          />
                        </svg>
                        <span>Đang nhận diện giọng nói...</span>
                      </>
                    ) : isRecording ? (
                      <>
                        <svg
                          className="h-4 w-4 text-white shrink-0"
                          xmlns="http://www.w3.org/2000/svg"
                          viewBox="0 0 20 20"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <rect x="5" y="5" width="10" height="10" rx="2" />
                        </svg>
                        <span>
                          Dừng ghi âm ·{' '}
                          <span className="font-mono tabular-nums">
                            {formatDuration(recordingSeconds)}
                          </span>
                        </span>
                      </>
                    ) : (
                      <>
                        <svg
                          className="h-4 w-4 text-sky-300 shrink-0"
                          xmlns="http://www.w3.org/2000/svg"
                          viewBox="0 0 20 20"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <path d="M7 4a3 3 0 016 0v6a3 3 0 11-6 0V4z" />
                          <path d="M5.5 9.643a.75.75 0 00-1.5 0V10c0 3.06 2.29 5.585 5.25 5.954V17.5h-1.5a.75.75 0 000 1.5h4.5a.75.75 0 000-1.5h-1.5v-1.546A6.001 6.001 0 0016 10v-.357a.75.75 0 00-1.5 0V10a4.5 4.5 0 01-9 0v-.357z" />
                        </svg>
                        <span>Nhập bằng giọng nói</span>
                      </>
                    )}
                  </button>

                  {/* Hands-Free AI Live Mic Button */}
                  <button
                    type="button"
                    onClick={handleToggleLive}
                    disabled={isRecording || transcribing}
                    aria-pressed={liveStatus !== 'idle'}
                    className={
                      "inline-flex items-center gap-2 rounded-full px-4 py-2.5 text-xs sm:text-sm font-semibold " +
                      "backdrop-blur-2xl backdrop-saturate-150 transition-all duration-150 " +
                      "hover:scale-[1.015] active:scale-[0.98] disabled:opacity-45 disabled:pointer-events-none " +
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/70 whitespace-nowrap shrink-0 " +
                      (liveStatus === 'active'
                        ? "bg-gradient-to-b from-emerald-400/80 to-teal-600/85 text-white border border-t-emerald-100/65 border-emerald-300/40 shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.5),0_10px_28px_rgba(16,185,129,0.35)]"
                        : liveStatus === 'connecting'
                        ? "bg-gradient-to-b from-sky-400/45 to-indigo-500/45 text-white border border-t-white/45 border-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.35)]"
                        : "bg-gradient-to-b from-cyan-400/25 via-sky-500/20 to-indigo-500/25 hover:from-cyan-400/35 hover:to-indigo-500/35 text-white border border-t-cyan-200/50 border-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.38),0_8px_24px_rgba(56,189,248,0.2)]")
                    }
                  >
                    {liveStatus === 'connecting' ? (
                      <>
                        <svg
                          className="animate-spin h-4 w-4 text-sky-100 shrink-0"
                          xmlns="http://www.w3.org/2000/svg"
                          fill="none"
                          viewBox="0 0 24 24"
                          aria-hidden="true"
                        >
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path
                            className="opacity-75"
                            fill="currentColor"
                            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                          />
                        </svg>
                        <span>Đang kết nối AI Live...</span>
                      </>
                    ) : liveStatus === 'active' ? (
                      <>
                        <svg
                          className="h-4 w-4 text-white shrink-0"
                          xmlns="http://www.w3.org/2000/svg"
                          viewBox="0 0 20 20"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <rect x="5" y="5" width="10" height="10" rx="2" />
                        </svg>
                        <span>
                          Kết thúc AI Live ·{' '}
                          <span className="font-mono tabular-nums">
                            {formatDuration(liveSeconds)}
                          </span>
                        </span>
                      </>
                    ) : (
                      <>
                        <svg
                          className="h-4 w-4 text-emerald-300 shrink-0"
                          xmlns="http://www.w3.org/2000/svg"
                          viewBox="0 0 20 20"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <path d="M7 4a3 3 0 016 0v6a3 3 0 11-6 0V4z" />
                          <path d="M5.5 9.643a.75.75 0 00-1.5 0V10c0 3.06 2.29 5.585 5.25 5.954V17.5h-1.5a.75.75 0 000 1.5h4.5a.75.75 0 000-1.5h-1.5v-1.546A6.001 6.001 0 0016 10v-.357a.75.75 0 00-1.5 0V10a4.5 4.5 0 01-9 0v-.357z" />
                        </svg>
                        <span>AI Live</span>
                      </>
                    )}
                  </button>

                  {liveStatus === 'active' && (
                    <button
                      type="button"
                      onClick={handleToggleLiveMute}
                      aria-pressed={liveMuted}
                      className={
                        "inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-semibold " +
                        "backdrop-blur-2xl transition-all duration-150 whitespace-nowrap shrink-0 " +
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70 " +
                        (liveMuted
                          ? "border border-amber-300/45 bg-amber-500/25 text-amber-100"
                          : "border border-white/20 bg-white/[0.08] hover:bg-white/[0.15] text-slate-100")
                      }
                    >
                      <span>{liveMuted ? 'Bật mic' : 'Tắt mic'}</span>
                    </button>
                  )}
                </div>

                <span className="text-xs text-slate-300/75">
                  {liveStatus === 'active'
                    ? liveMuted
                      ? 'Micro đang tạm tắt — nhấn Bật mic để nói tiếp'
                      : liveSpeaking
                      ? 'AI Live đang trả lời (nói để ngắt lời bất kỳ lúc nào)'
                      : 'Trò chuyện rảnh tay đang bật — hãy nói tự nhiên'
                    : liveStatus === 'connecting'
                    ? 'Đang mở kênh thoại AI Live...'
                    : isRecording
                    ? 'Đang thu âm — nhấn lại để chuyển thành chữ'
                    : transcribing
                    ? 'Đang chuyển âm thanh thành văn bản...'
                    : 'Nhấn Nhập bằng giọng nói để ghi chữ hoặc AI Live để trò chuyện rảnh tay'}
                </span>
              </div>

              {liveStatus !== 'idle' && (liveUserText || liveModelText) && (
                <div className="mt-3 rounded-[18px] border border-t-white/25 border-white/12 bg-white/[0.05] backdrop-blur-xl p-3.5 space-y-2 text-xs">
                  {liveUserText && (
                    <p className="text-slate-200/90 leading-relaxed">
                      <span className="font-semibold text-sky-300">Bạn: </span>
                      {liveUserText}
                    </p>
                  )}
                  {liveModelText && (
                    <div className="flex items-start justify-between gap-3">
                      <p className="text-slate-100 leading-relaxed">
                        <span className="font-semibold text-emerald-300">AI Live: </span>
                        {liveModelText}
                      </p>
                      <button
                        type="button"
                        onClick={() =>
                          setText((prev) =>
                            prev.trim()
                              ? `${prev.trimEnd()}\n${liveModelText.trim()}`
                              : liveModelText.trim()
                          )
                        }
                        className="rounded-full border border-white/15 bg-white/[0.08] hover:bg-white/[0.16] px-2.5 py-1 text-[11px] font-medium text-sky-200 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60"
                      >
                        Chèn vào khung
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div className="mt-4 pt-5 border-t border-white/12 flex flex-wrap gap-3 items-center justify-between">
                <div className="flex flex-wrap gap-3">
                  <Button
                    type="button"
                    onClick={handleSynthesize}
                    disabled={loading || !text.trim()}
                    loading={loading}
                    className="px-7 py-3.5 text-sm sm:text-base font-bold"
                  >
                    Tạo giọng nói ngay
                  </Button>
                  <Button
                    type="button"
                    variant="liquid"
                    onClick={handleDownload}
                    disabled={!audioUrl}
                    className="px-6 py-3.5"
                  >
                    Tải file (.wav)
                  </Button>
                </div>

                {audioUrl && (
                  <div className="flex-grow min-w-[250px] max-w-md rounded-full border border-t-white/35 border-white/15 bg-gradient-to-b from-white/[0.12] to-white/[0.04] backdrop-blur-2xl px-4 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.3),0_12px_32px_rgba(0,0,0,0.35)]">
                    <audio
                      ref={audioRef}
                      src={audioUrl}
                      controls
                      className="w-full h-10 [color-scheme:dark]"
                    />
                  </div>
                )}
              </div>

              {(error || serverStatusMsg) && (
                <div
                  role="alert"
                  className={
                    "mt-4 rounded-[18px] border backdrop-blur-2xl p-4 text-sm font-medium shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] space-y-3 " +
                    (serverStatusMsg && !error
                      ? "border-t-emerald-300/45 border-emerald-400/30 bg-emerald-500/20 text-emerald-100"
                      : "border-t-red-300/45 border-red-400/30 bg-red-500/20 text-red-100")
                  }
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <svg
                      className={
                        "h-5 w-5 shrink-0 mt-0.5 " +
                        (serverStatusMsg && !error ? "text-emerald-200" : "text-red-200")
                      }
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z"
                        clipRule="evenodd"
                      />
                    </svg>
                    <div className="space-y-2 flex-1 min-w-0">
                      <p className="leading-relaxed break-words [overflow-wrap:anywhere]">
                        {error || serverStatusMsg}
                      </p>
                      {(isNativeWebView() ||
                        (error ?? '').includes('máy chủ') ||
                        (error ?? '').includes('AI Live')) && (
                        <button
                          type="button"
                          onClick={() => {
                            setServerUrlInput(getApiBaseUrl());
                            setShowServerConfig((prev) => !prev);
                          }}
                          className="text-xs font-semibold text-sky-200 underline underline-offset-2 hover:text-white transition-colors"
                        >
                          {showServerConfig
                            ? 'Ẩn cấu hình URL máy chủ'
                            : 'Đổi URL máy chủ backend (HTTPS)'}
                        </button>
                      )}
                    </div>
                  </div>

                  {showServerConfig && (
                    <div className="pt-2 border-t border-white/15 flex flex-col sm:flex-row gap-2">
                      <input
                        type="url"
                        value={serverUrlInput}
                        onChange={(e) => setServerUrlInput(e.target.value)}
                        placeholder="https://your-server.onrender.com"
                        aria-label="URL máy chủ backend HTTPS"
                        className="flex-1 min-w-0 rounded-[12px] border border-white/25 bg-slate-950/55 px-3 py-2 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-300/60"
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={testingServerUrl}
                          onClick={async () => {
                            setTestingServerUrl(true);
                            setServerStatusMsg(null);
                            const saved = setCustomApiBaseUrl(serverUrlInput);
                            setServerUrlInput(saved || getApiBaseUrl());
                            const diag = await diagnoseBackendConnection();
                            setTestingServerUrl(false);
                            if (diag) {
                              setError(diag);
                            } else {
                              setError(null);
                              setShowServerConfig(false);
                              setServerStatusMsg(
                                'Kết nối máy chủ thành công! Bạn có thể sử dụng AI Live và Tạo giọng nói.'
                              );
                            }
                          }}
                          className="rounded-[12px] bg-sky-500/80 hover:bg-sky-500 disabled:opacity-50 px-3.5 py-2 text-xs font-semibold text-white transition-colors whitespace-nowrap"
                        >
                          {testingServerUrl ? 'Đang kiểm tra...' : 'Lưu & Kiểm tra'}
                        </button>
                        <button
                          type="button"
                          disabled={testingServerUrl}
                          onClick={() => {
                            setCustomApiBaseUrl('');
                            setServerUrlInput(getApiBaseUrl());
                            setShowServerConfig(false);
                            setServerStatusMsg(null);
                            setError(null);
                          }}
                          className="rounded-[12px] border border-white/25 bg-white/10 hover:bg-white/20 px-3 py-2 text-xs font-medium text-slate-100 transition-colors whitespace-nowrap"
                        >
                          Mặc định
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </LiquidCard>
          </div>
        </div>

        {/* Full-Width Liquid Glass Capability Strip */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="relative overflow-hidden rounded-[24px] border border-t-white/35 border-white/15 bg-gradient-to-br from-white/[0.11] to-white/[0.03] backdrop-blur-2xl backdrop-saturate-150 p-5 text-center shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.32),0_18px_40px_rgba(0,0,0,0.4)]">
            <div className="text-2xl sm:text-3xl font-bold font-mono tabular-nums text-cyan-200">
              40
            </div>
            <div className="text-xs font-medium text-slate-200/80 mt-1">
              Giọng Việt
            </div>
          </div>
          <div className="relative overflow-hidden rounded-[24px] border border-t-white/35 border-white/15 bg-gradient-to-br from-white/[0.11] to-white/[0.03] backdrop-blur-2xl backdrop-saturate-150 p-5 text-center shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.32),0_18px_40px_rgba(0,0,0,0.4)]">
            <div className="text-2xl sm:text-3xl font-bold font-mono tabular-nums text-sky-200">
              30
            </div>
            <div className="text-xs font-medium text-slate-200/80 mt-1">
              Ngôn ngữ
            </div>
          </div>
          <div className="relative overflow-hidden rounded-[24px] border border-t-white/35 border-white/15 bg-gradient-to-br from-white/[0.11] to-white/[0.03] backdrop-blur-2xl backdrop-saturate-150 p-5 text-center shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.32),0_18px_40px_rgba(0,0,0,0.4)]">
            <div className="text-2xl sm:text-3xl font-bold font-mono tabular-nums text-emerald-200">
              24k
            </div>
            <div className="text-xs font-medium text-slate-200/80 mt-1">
              Sampling Rate
            </div>
          </div>
          <div className="relative overflow-hidden rounded-[24px] border border-t-white/35 border-white/15 bg-gradient-to-br from-white/[0.11] to-white/[0.03] backdrop-blur-2xl backdrop-saturate-150 p-5 text-center shadow-[inset_0_1.5px_1px_rgba(255,255,255,0.32),0_18px_40px_rgba(0,0,0,0.4)]">
            <div className="text-2xl sm:text-3xl font-bold font-mono tabular-nums text-indigo-200">
              AI
            </div>
            <div className="text-xs font-medium text-slate-200/80 mt-1">
              Pitch Shift
            </div>
          </div>
        </div>

        {/* Developer Footer */}
        <footer className="rounded-[22px] border border-t-white/25 border-white/10 bg-gradient-to-r from-white/[0.08] via-white/[0.04] to-white/[0.08] backdrop-blur-2xl px-6 py-4 text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]">
          <p className="text-xs sm:text-sm text-slate-200/85 font-medium">
            GIỌNG NÓI VIỆT · Ứng dụng tạo giọng nói cho người Việt · Nhà phát triển:{' '}
            <span className="font-semibold text-sky-200">Tân Nguyễn</span>
          </p>
        </footer>
      </div>
    </div>
  );
}
