export type BgmStyle =
  | 'sad_piano'
  | 'happy_guitar'
  | 'news_march'
  | 'folk_flute'
  | 'cinematic'
  | 'marimba_playful'
  | 'ambient';

export interface MixBgmOptions {
  description: string;
  speechText: string;
  volumePercent: number;
}

const SAMPLE_RATE = 44100;
const INTRO_SECONDS = 1.5;
const OUTRO_SECONDS = 2.0;

const normalizeForMatch = (input: string): string =>
  input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');

const containsAnyKeyword = (haystack: string, keywords: string[]): boolean => {
  const normalizedHaystack = normalizeForMatch(haystack);
  return keywords.some((kw) => normalizedHaystack.includes(normalizeForMatch(kw)));
};

export function detectBgmStyle(description: string, speechText: string): BgmStyle {
  const desc = description.trim();
  const source = desc.length > 0 ? desc : speechText;

  // 1. Traditional Vietnamese folk instruments (Sáo trúc, Đàn tranh, Quê hương)
  const folkKeywords = ['sáo trúc', 'đàn tranh', 'đàn bầu', 'quê hương', 'miền nam', 'dân ca'];
  if (containsAnyKeyword(source, folkKeywords)) {
    return 'folk_flute';
  }

  // 2. Bright playful marimba / chime
  const marimbaKeywords = ['marimba', 'nhạc chuông', 'hồn nhiên', 'trong trẻo', 'vui nhộn'];
  if (containsAnyKeyword(source, marimbaKeywords)) {
    return 'marimba_playful';
  }

  // 3. Broadcast, announcement, news & propaganda (prioritized ahead of generic "nhẹ nhàng")
  const newsKeywords = [
    'tin tức',
    'tuyên truyền',
    'phát thanh',
    'thông báo',
    'thời sự',
    'bản tin',
    'thể thao',
    'chính luận',
    'trang trọng',
    'nghiêm túc',
    'mạnh mẽ',
    'đều nhịp',
    'rõ nhịp',
    'tiết tấu nhanh',
    'hùng hồn',
    'cập nhật',
    'chiến thắng',
    'khẩn cấp',
    'news',
    'breaking',
    'broadcast',
  ];
  if (containsAnyKeyword(source, newsKeywords)) {
    return 'news_march';
  }

  // 4. Cinematic / soundtrack
  const cinematicKeywords = ['điện ảnh', 'chiều sâu', 'lôi cuốn', 'cinematic', 'epic', 'trailer'];
  if (containsAnyKeyword(source, cinematicKeywords)) {
    return 'cinematic';
  }

  // 5. Explicit ambient / rain soundscape
  const ambientKeywords = ['ambient', 'tiếng mưa', 'mưa nhẹ', 'thư giãn', 'thiền'];
  if (containsAnyKeyword(source, ambientKeywords)) {
    return 'ambient';
  }

  // 6. Emotional minor piano / gentle ballad
  const sadKeywords = [
    'buồn',
    'khóc',
    'tâm sự',
    'nhẹ nhàng',
    'piano',
    'da diết',
    'lắng đọng',
    'sâu lắng',
    'trầm lắng',
    'tâm trạng',
    'cô đơn',
    'hoài niệm',
    'kỷ niệm',
    'chia tay',
    'mưa',
    'sad',
    'melancholy',
    'ballad',
    'emotional',
  ];
  if (containsAnyKeyword(source, sadKeywords)) {
    return 'sad_piano';
  }

  // 7. Upbeat major acoustic guitar
  const happyKeywords = [
    'vui',
    'hào hứng',
    'guitar',
    'tươi sáng',
    'tươi vui',
    'rộn ràng',
    'phấn khởi',
    'tích cực',
    'ấm áp',
    'năng lượng',
    'sôi động',
    'trẻ trung',
    'yêu đời',
    'hạnh phúc',
    'du lịch',
    'happy',
    'upbeat',
    'cheerful',
    'acoustic',
  ];
  if (containsAnyKeyword(source, happyKeywords)) {
    return 'happy_guitar';
  }

  return 'ambient';
}

function createOfflineContext(
  channels: number,
  length: number,
  sampleRate: number
): OfflineAudioContext {
  const Ctor =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;
  if (!Ctor) {
    throw new Error('Trình duyệt không hỗ trợ OfflineAudioContext để trộn nhạc nền.');
  }
  return new Ctor(channels, length, sampleRate);
}

function createImpulseResponse(
  ctx: BaseAudioContext,
  durationSec: number,
  decay: number
): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const channelData = buffer.getChannelData(ch);
    let seed = (ch + 1) * 1337;
    for (let i = 0; i < length; i++) {
      seed = (seed * 16807) % 2147483647;
      const white = (seed / 2147483647) * 2 - 1;
      const env = Math.pow(1 - i / length, decay);
      const fadeIn = Math.min(1, i / (ctx.sampleRate * 0.018));
      channelData[i] = white * env * fadeIn * 0.55;
    }
  }
  return buffer;
}

function connectWithPan(
  ctx: BaseAudioContext,
  sourceNode: AudioNode,
  destination: AudioNode,
  panValue: number
) {
  if (typeof ctx.createStereoPanner === 'function' && Math.abs(panValue) > 0.01) {
    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(Math.max(-1, Math.min(1, panValue)), 0);
    sourceNode.connect(panner);
    panner.connect(destination);
  } else {
    sourceNode.connect(destination);
  }
}

function schedulePianoNote(
  ctx: BaseAudioContext,
  dryDest: AudioNode,
  wetDest: AudioNode,
  freq: number,
  startTime: number,
  duration: number,
  velocity: number,
  pan = 0
) {
  if (startTime < 0 || duration <= 0.02) return;

  const noteGain = ctx.createGain();
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(Math.min(3200, freq * 5.2), startTime);
  filter.frequency.exponentialRampToValueAtTime(Math.max(380, freq * 1.6), startTime + duration);
  filter.Q.setValueAtTime(0.7, startTime);

  const osc1 = ctx.createOscillator();
  osc1.type = 'triangle';
  osc1.frequency.setValueAtTime(freq, startTime);

  const osc2 = ctx.createOscillator();
  osc2.type = 'sine';
  osc2.frequency.setValueAtTime(freq * 2, startTime);
  const g2 = ctx.createGain();
  g2.gain.setValueAtTime(0.24, startTime);

  const osc3 = ctx.createOscillator();
  osc3.type = 'sine';
  osc3.frequency.setValueAtTime(freq * 3, startTime);
  const g3 = ctx.createGain();
  g3.gain.setValueAtTime(0.08, startTime);

  osc1.connect(filter);
  osc2.connect(g2);
  g2.connect(filter);
  osc3.connect(g3);
  g3.connect(filter);

  filter.connect(noteGain);

  const peak = Math.max(0.001, velocity);
  noteGain.gain.setValueAtTime(0.0001, startTime);
  noteGain.gain.linearRampToValueAtTime(peak, startTime + 0.018);
  noteGain.gain.exponentialRampToValueAtTime(
    peak * 0.42,
    startTime + Math.min(0.45, duration * 0.35)
  );
  noteGain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  connectWithPan(ctx, noteGain, dryDest, pan);
  const wetSend = ctx.createGain();
  wetSend.gain.setValueAtTime(0.48, startTime);
  noteGain.connect(wetSend);
  wetSend.connect(wetDest);

  const stopAt = startTime + duration + 0.06;
  osc1.start(startTime);
  osc2.start(startTime);
  osc3.start(startTime);
  osc1.stop(stopAt);
  osc2.stop(stopAt);
  osc3.stop(stopAt);
}

function scheduleGuitarPluck(
  ctx: BaseAudioContext,
  dryDest: AudioNode,
  wetDest: AudioNode,
  freq: number,
  startTime: number,
  duration: number,
  velocity: number,
  pan = 0
) {
  if (startTime < 0 || duration <= 0.02) return;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(Math.min(4200, freq * 7), startTime);
  filter.frequency.exponentialRampToValueAtTime(Math.max(480, freq * 1.9), startTime + 0.28);
  filter.Q.setValueAtTime(1.1, startTime);

  const osc1 = ctx.createOscillator();
  osc1.type = 'triangle';
  osc1.frequency.setValueAtTime(freq, startTime);

  const osc2 = ctx.createOscillator();
  osc2.type = 'sawtooth';
  osc2.frequency.setValueAtTime(freq, startTime);
  const sawGain = ctx.createGain();
  sawGain.gain.setValueAtTime(0.22, startTime);
  sawGain.gain.exponentialRampToValueAtTime(0.03, startTime + Math.min(0.35, duration));

  osc1.connect(filter);
  osc2.connect(sawGain);
  sawGain.connect(filter);

  const amp = ctx.createGain();
  const peak = Math.max(0.001, velocity);
  amp.gain.setValueAtTime(0.0001, startTime);
  amp.gain.linearRampToValueAtTime(peak, startTime + 0.009);
  amp.gain.exponentialRampToValueAtTime(peak * 0.32, startTime + Math.min(0.25, duration * 0.4));
  amp.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  filter.connect(amp);
  connectWithPan(ctx, amp, dryDest, pan);

  const wetSend = ctx.createGain();
  wetSend.gain.setValueAtTime(0.24, startTime);
  amp.connect(wetSend);
  wetSend.connect(wetDest);

  const stopAt = startTime + duration + 0.04;
  osc1.start(startTime);
  osc2.start(startTime);
  osc1.stop(stopAt);
  osc2.stop(stopAt);
}

function scheduleBambooFluteNote(
  ctx: BaseAudioContext,
  dryDest: AudioNode,
  wetDest: AudioNode,
  noiseBuffer: AudioBuffer,
  freq: number,
  startTime: number,
  duration: number,
  velocity: number,
  pan = 0
) {
  if (startTime < 0 || duration <= 0.08) return;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(Math.min(3400, freq * 3.6), startTime);
  filter.Q.setValueAtTime(0.6, startTime);

  // Expressive breathy bamboo flute core
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  // Slight grace pitch glide into the note
  osc.frequency.setValueAtTime(freq * 0.96, startTime);
  osc.frequency.exponentialRampToValueAtTime(freq, Math.min(startTime + 0.09, startTime + duration * 0.4));

  const harmonic = ctx.createOscillator();
  harmonic.type = 'triangle';
  harmonic.frequency.setValueAtTime(freq * 2, startTime);
  const hGain = ctx.createGain();
  hGain.gain.setValueAtTime(0.11, startTime);

  // Gentle vibrato LFO
  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.setValueAtTime(4.8, startTime);
  const lfoGain = ctx.createGain();
  lfoGain.gain.setValueAtTime(freq * 0.008, startTime);
  lfo.connect(lfoGain);
  lfoGain.connect(osc.frequency);

  // Soft airy breath transient
  const breath = ctx.createBufferSource();
  breath.buffer = noiseBuffer;
  breath.loop = true;
  const breathFilter = ctx.createBiquadFilter();
  breathFilter.type = 'bandpass';
  breathFilter.frequency.setValueAtTime(Math.min(3600, freq * 2.2), startTime);
  breathFilter.Q.setValueAtTime(2.4, startTime);
  const breathGain = ctx.createGain();
  breathGain.gain.setValueAtTime(0.035, startTime);

  osc.connect(filter);
  harmonic.connect(hGain);
  hGain.connect(filter);
  breath.connect(breathFilter);
  breathFilter.connect(breathGain);
  breathGain.connect(filter);

  const amp = ctx.createGain();
  const attack = Math.min(0.14, duration * 0.25);
  const release = Math.min(0.24, duration * 0.35);
  const peak = Math.max(0.001, velocity);

  amp.gain.setValueAtTime(0.0001, startTime);
  amp.gain.linearRampToValueAtTime(peak, startTime + attack);
  amp.gain.setValueAtTime(peak * 0.9, Math.max(startTime + attack, startTime + duration - release));
  amp.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  filter.connect(amp);
  connectWithPan(ctx, amp, dryDest, pan);

  const wetSend = ctx.createGain();
  wetSend.gain.setValueAtTime(0.46, startTime);
  amp.connect(wetSend);
  wetSend.connect(wetDest);

  const stopAt = startTime + duration + 0.06;
  osc.start(startTime);
  harmonic.start(startTime);
  lfo.start(startTime);
  breath.start(startTime);
  osc.stop(stopAt);
  harmonic.stop(stopAt);
  lfo.stop(stopAt);
  breath.stop(stopAt);
}

function scheduleDanTranhPluck(
  ctx: BaseAudioContext,
  dryDest: AudioNode,
  wetDest: AudioNode,
  freq: number,
  startTime: number,
  duration: number,
  velocity: number,
  pan = 0
) {
  if (startTime < 0 || duration <= 0.04) return;

  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.setValueAtTime(Math.min(3600, freq * 2.5), startTime);
  filter.Q.setValueAtTime(0.75, startTime);

  const osc1 = ctx.createOscillator();
  osc1.type = 'triangle';
  osc1.frequency.setValueAtTime(freq, startTime);

  const osc2 = ctx.createOscillator();
  osc2.type = 'sine';
  osc2.frequency.setValueAtTime(freq * 3, startTime);
  const g2 = ctx.createGain();
  g2.gain.setValueAtTime(0.22, startTime);
  g2.gain.exponentialRampToValueAtTime(0.02, startTime + Math.min(0.3, duration));

  osc1.connect(filter);
  osc2.connect(g2);
  g2.connect(filter);

  const amp = ctx.createGain();
  const peak = Math.max(0.001, velocity);
  amp.gain.setValueAtTime(0.0001, startTime);
  amp.gain.linearRampToValueAtTime(peak, startTime + 0.006);
  amp.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  filter.connect(amp);
  connectWithPan(ctx, amp, dryDest, pan);

  const wetSend = ctx.createGain();
  wetSend.gain.setValueAtTime(0.38, startTime);
  amp.connect(wetSend);
  wetSend.connect(wetDest);

  const stopAt = startTime + duration + 0.04;
  osc1.start(startTime);
  osc2.start(startTime);
  osc1.stop(stopAt);
  osc2.stop(stopAt);
}

function scheduleMarimbaBar(
  ctx: BaseAudioContext,
  dryDest: AudioNode,
  wetDest: AudioNode,
  freq: number,
  startTime: number,
  duration: number,
  velocity: number,
  pan = 0
) {
  if (startTime < 0 || duration <= 0.02) return;

  // Classic woody marimba: pure fundamental + quick 4th harmonic mallet click
  const osc1 = ctx.createOscillator();
  osc1.type = 'sine';
  osc1.frequency.setValueAtTime(freq, startTime);

  const osc4 = ctx.createOscillator();
  osc4.type = 'sine';
  osc4.frequency.setValueAtTime(freq * 4, startTime);
  const g4 = ctx.createGain();
  g4.gain.setValueAtTime(0.24, startTime);
  g4.gain.exponentialRampToValueAtTime(0.001, startTime + Math.min(0.065, duration));

  const amp = ctx.createGain();
  const peak = Math.max(0.001, velocity);
  amp.gain.setValueAtTime(0.0001, startTime);
  amp.gain.linearRampToValueAtTime(peak, startTime + 0.005);
  amp.gain.exponentialRampToValueAtTime(0.0001, startTime + Math.min(duration, 0.55));

  osc1.connect(amp);
  osc4.connect(g4);
  g4.connect(amp);

  connectWithPan(ctx, amp, dryDest, pan);
  const wetSend = ctx.createGain();
  wetSend.gain.setValueAtTime(0.28, startTime);
  amp.connect(wetSend);
  wetSend.connect(wetDest);

  const stopAt = startTime + Math.min(duration, 0.55) + 0.04;
  osc1.start(startTime);
  osc4.start(startTime);
  osc1.stop(stopAt);
  osc4.stop(stopAt);
}

function schedulePadChord(
  ctx: BaseAudioContext,
  dryDest: AudioNode,
  wetDest: AudioNode,
  freqs: number[],
  startTime: number,
  duration: number,
  velocity: number,
  cutoffHz = 820
) {
  if (duration <= 0.1) return;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(cutoffHz, startTime);
  filter.Q.setValueAtTime(0.5, startTime);

  const chordGain = ctx.createGain();
  const attack = Math.min(0.85, duration * 0.3);
  const release = Math.min(0.95, duration * 0.32);
  const peak = Math.max(0.001, velocity / Math.max(1, Math.sqrt(freqs.length)));

  chordGain.gain.setValueAtTime(0.0001, startTime);
  chordGain.gain.linearRampToValueAtTime(peak, startTime + attack);
  chordGain.gain.setValueAtTime(peak, Math.max(startTime + attack, startTime + duration - release));
  chordGain.gain.linearRampToValueAtTime(0.0001, startTime + duration);

  filter.connect(chordGain);
  chordGain.connect(dryDest);

  const wetSend = ctx.createGain();
  wetSend.gain.setValueAtTime(0.45, startTime);
  chordGain.connect(wetSend);
  wetSend.connect(wetDest);

  const stopAt = startTime + duration + 0.05;
  freqs.forEach((f, idx) => {
    const osc = ctx.createOscillator();
    osc.type = idx % 2 === 0 ? 'sine' : 'triangle';
    osc.frequency.setValueAtTime(f, startTime);
    osc.detune.setValueAtTime(idx % 2 === 0 ? -4 : 4, startTime);
    osc.connect(filter);
    osc.start(startTime);
    osc.stop(stopAt);
  });
}

function scheduleBroadcastPulseNote(
  ctx: BaseAudioContext,
  dryDest: AudioNode,
  wetDest: AudioNode,
  freq: number,
  startTime: number,
  duration: number,
  velocity: number,
  pan = 0
) {
  if (startTime < 0 || duration <= 0.02) return;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(Math.min(2600, freq * 4.5), startTime);
  filter.frequency.exponentialRampToValueAtTime(Math.max(450, freq * 1.4), startTime + duration);

  const osc = ctx.createOscillator();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq, startTime);

  const sub = ctx.createOscillator();
  sub.type = 'sine';
  sub.frequency.setValueAtTime(freq * 0.5, startTime);
  const subGain = ctx.createGain();
  subGain.gain.setValueAtTime(0.35, startTime);

  osc.connect(filter);
  sub.connect(subGain);
  subGain.connect(filter);

  const amp = ctx.createGain();
  const peak = Math.max(0.001, velocity);
  amp.gain.setValueAtTime(0.0001, startTime);
  amp.gain.linearRampToValueAtTime(peak, startTime + 0.008);
  amp.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  filter.connect(amp);
  connectWithPan(ctx, amp, dryDest, pan);

  const wetSend = ctx.createGain();
  wetSend.gain.setValueAtTime(0.18, startTime);
  amp.connect(wetSend);
  wetSend.connect(wetDest);

  const stopAt = startTime + duration + 0.03;
  osc.start(startTime);
  sub.start(startTime);
  osc.stop(stopAt);
  sub.stop(stopAt);
}

function schedulePercussionTick(
  ctx: BaseAudioContext,
  dest: AudioNode,
  noiseBuffer: AudioBuffer,
  startTime: number,
  type: 'kick' | 'shaker' | 'tick',
  velocity: number
) {
  if (type === 'kick') {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(115, startTime);
    osc.frequency.exponentialRampToValueAtTime(46, startTime + 0.11);

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.0001, startTime);
    amp.gain.linearRampToValueAtTime(velocity, startTime + 0.005);
    amp.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.16);

    osc.connect(amp);
    amp.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + 0.18);
    return;
  }

  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer;

  const filter = ctx.createBiquadFilter();
  filter.type = type === 'shaker' ? 'bandpass' : 'highpass';
  filter.frequency.setValueAtTime(type === 'shaker' ? 5200 : 3800, startTime);
  filter.Q.setValueAtTime(type === 'shaker' ? 1.4 : 0.8, startTime);

  const amp = ctx.createGain();
  const dur = type === 'shaker' ? 0.055 : 0.032;
  amp.gain.setValueAtTime(0.0001, startTime);
  amp.gain.linearRampToValueAtTime(velocity, startTime + 0.004);
  amp.gain.exponentialRampToValueAtTime(0.0001, startTime + dur);

  src.connect(filter);
  filter.connect(amp);
  amp.connect(dest);
  src.start(startTime);
  src.stop(startTime + dur + 0.02);
}

function createNoiseBuffer(ctx: BaseAudioContext, seconds = 0.25): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let seed = 918273;
  for (let i = 0; i < length; i++) {
    seed = (seed * 16807) % 2147483647;
    data[i] = (seed / 2147483647) * 2 - 1;
  }
  return buffer;
}

function scheduleSoftRainLayer(
  ctx: BaseAudioContext,
  dest: AudioNode,
  totalDuration: number
) {
  const rainNoise = createNoiseBuffer(ctx, 2.0);
  const src = ctx.createBufferSource();
  src.buffer = rainNoise;
  src.loop = true;

  const lpf = ctx.createBiquadFilter();
  lpf.type = 'lowpass';
  lpf.frequency.setValueAtTime(1650, 0);
  lpf.Q.setValueAtTime(0.5, 0);

  const hpf = ctx.createBiquadFilter();
  hpf.type = 'highpass';
  hpf.frequency.setValueAtTime(280, 0);

  const rainGain = ctx.createGain();
  rainGain.gain.setValueAtTime(0.048, 0);

  src.connect(hpf);
  hpf.connect(lpf);
  lpf.connect(rainGain);
  rainGain.connect(dest);

  src.start(0);
  src.stop(totalDuration + 0.05);
}

function scheduleProceduralBgm(
  ctx: OfflineAudioContext,
  bgmMasterBus: AudioNode,
  style: BgmStyle,
  totalDuration: number,
  description: string
) {
  const convolver = ctx.createConvolver();
  convolver.buffer = createImpulseResponse(
    ctx,
    style === 'sad_piano' || style === 'ambient' || style === 'cinematic' || style === 'folk_flute'
      ? 2.4
      : 1.35,
    style === 'sad_piano' || style === 'folk_flute' ? 2.6 : 3.2
  );
  const reverbReturn = ctx.createGain();
  reverbReturn.gain.setValueAtTime(style === 'news_march' ? 0.25 : 0.46, 0);
  convolver.connect(reverbReturn);
  reverbReturn.connect(bgmMasterBus);

  const dryBus = ctx.createGain();
  dryBus.gain.setValueAtTime(1.0, 0);
  dryBus.connect(bgmMasterBus);

  if (style === 'folk_flute') {
    // Vietnamese Southern pentatonic mode: D - F - G - A - C (Hò - Xự - Xang - Xê - Cống)
    const beat = 60 / 68;
    const barDuration = beat * 4;
    const noiseBuffer = createNoiseBuffer(ctx, 1.0);
    const phrases = [
      {
        pad: [146.83, 220.0, 293.66],
        flute: [587.33, 698.46, 783.99, 698.46],
        zither: [293.66, 349.23, 392.0, 440.0, 523.25],
      },
      {
        pad: [174.61, 220.0, 261.63],
        flute: [523.25, 440.0, 392.0, 440.0],
        zither: [261.63, 349.23, 440.0, 523.25, 440.0],
      },
      {
        pad: [196.0, 293.66, 392.0],
        flute: [392.0, 440.0, 523.25, 587.33],
        zither: [293.66, 392.0, 440.0, 587.33, 523.25],
      },
      {
        pad: [146.83, 220.0, 349.23],
        flute: [440.0, 392.0, 349.23, 293.66],
        zither: [220.0, 293.66, 349.23, 440.0, 293.66],
      },
    ];

    let barIndex = 0;
    for (let t = 0; t < totalDuration; t += barDuration) {
      const phrase = phrases[barIndex % phrases.length];
      const barLen = Math.min(barDuration, totalDuration - t);

      schedulePadChord(ctx, dryBus, convolver, phrase.pad, t, barLen + 0.25, 0.2, 650);

      // Gentle Dan Tranh zither arpeggio
      phrase.zither.forEach((zf, idx) => {
        const zTime = t + idx * (beat * 0.72);
        if (zTime < totalDuration - 0.12) {
          scheduleDanTranhPluck(
            ctx,
            dryBus,
            convolver,
            zf,
            zTime,
            beat * 1.9,
            0.2,
            (idx - 2) * 0.16
          );
        }
      });

      // Lyrical Sao Truc flute phrasing
      const f1 = t + beat * 0.25;
      const f2 = t + beat * 2.0;
      if (f1 < totalDuration - 0.25) {
        scheduleBambooFluteNote(
          ctx,
          dryBus,
          convolver,
          noiseBuffer,
          phrase.flute[0],
          f1,
          beat * 1.45,
          0.19,
          -0.12
        );
      }
      if (f2 < totalDuration - 0.25) {
        scheduleBambooFluteNote(
          ctx,
          dryBus,
          convolver,
          noiseBuffer,
          phrase.flute[1],
          f2,
          beat * 1.65,
          0.17,
          0.12
        );
      }

      barIndex++;
    }
    return;
  }

  if (style === 'marimba_playful') {
    const beat = 60 / 114;
    const eighth = beat * 0.5;
    const barDuration = beat * 4;
    const noiseBuffer = createNoiseBuffer(ctx);
    const progression = [
      { bass: 130.81, notes: [523.25, 659.25, 783.99, 659.25, 523.25, 783.99, 659.25, 587.33] }, // C
      { bass: 98.0, notes: [392.0, 493.88, 587.33, 493.88, 392.0, 587.33, 659.25, 587.33] }, // G
      { bass: 110.0, notes: [440.0, 523.25, 659.25, 523.25, 440.0, 659.25, 783.99, 659.25] }, // Am
      { bass: 87.31, notes: [349.23, 440.0, 523.25, 440.0, 349.23, 523.25, 587.33, 523.25] }, // F
    ];

    let barIndex = 0;
    for (let t = 0; t < totalDuration; t += barDuration) {
      const chord = progression[barIndex % progression.length];
      for (let step = 0; step < 8; step++) {
        const st = t + step * eighth;
        if (st >= totalDuration - 0.06) break;

        scheduleMarimbaBar(
          ctx,
          dryBus,
          convolver,
          chord.notes[step],
          st,
          eighth * 1.4,
          step % 2 === 0 ? 0.24 : 0.16,
          ((step % 4) - 1.5) * 0.18
        );

        if (step % 4 === 0) {
          scheduleMarimbaBar(ctx, dryBus, convolver, chord.bass * 2, st, beat * 0.9, 0.22, 0);
        } else if (step % 2 === 1) {
          schedulePercussionTick(ctx, dryBus, noiseBuffer, st, 'shaker', 0.045);
        }
      }
      barIndex++;
    }
    return;
  }

  if (style === 'cinematic') {
    const beat = 60 / 68;
    const barDuration = beat * 4;
    const progression = [
      { sub: 73.42, pad: [146.83, 220.0, 261.63, 349.23], motif: [440.0, 523.25, 587.33] }, // Dm9
      { sub: 58.27, pad: [116.54, 174.61, 220.0, 293.66], motif: [349.23, 440.0, 523.25] }, // Bbmaj7
      { sub: 87.31, pad: [174.61, 220.0, 261.63, 329.63], motif: [523.25, 440.0, 392.0] }, // Fmaj7
      { sub: 65.41, pad: [130.81, 196.0, 246.94, 329.63], motif: [392.0, 440.0, 493.88] }, // Cmaj7
    ];

    let barIndex = 0;
    for (let t = 0; t < totalDuration; t += barDuration) {
      const chord = progression[barIndex % progression.length];
      const barLen = Math.min(barDuration, totalDuration - t);

      schedulePadChord(ctx, dryBus, convolver, chord.pad, t, barLen + 0.3, 0.28, 920);
      schedulePianoNote(ctx, dryBus, convolver, chord.sub * 2, t, beat * 3.6, 0.26, 0);

      chord.motif.forEach((mf, idx) => {
        const mt = t + (idx + 0.5) * beat;
        if (mt < totalDuration - 0.2) {
          schedulePianoNote(ctx, dryBus, convolver, mf, mt, beat * 1.8, 0.19, (idx - 1) * 0.22);
        }
      });

      barIndex++;
    }
    return;
  }

  if (style === 'sad_piano') {
    const beat = 60 / 64;
    const barDuration = beat * 4;
    const progression = [
      { bass: 110.0, notes: [220.0, 261.63, 329.63, 493.88], melody: [659.25, 587.33, 523.25] },
      { bass: 87.31, notes: [174.61, 220.0, 261.63, 329.63], melody: [523.25, 493.88, 440.0] },
      { bass: 146.83, notes: [220.0, 261.63, 329.63, 349.23], melody: [587.33, 523.25, 440.0] },
      { bass: 82.41, notes: [164.81, 246.94, 293.66, 392.0], melody: [493.88, 440.0, 392.0] },
    ];

    let barIndex = 0;
    for (let t = 0; t < totalDuration; t += barDuration) {
      const chord = progression[barIndex % progression.length];
      const barLen = Math.min(barDuration, totalDuration - t);

      schedulePadChord(ctx, dryBus, convolver, chord.notes, t, barLen + 0.15, 0.22, 680);
      schedulePianoNote(ctx, dryBus, convolver, chord.bass, t, beat * 3.4, 0.28, -0.15);

      const arpPattern = [0, 1, 2, 3, 2, 1];
      arpPattern.forEach((idx, step) => {
        const noteTime = t + step * (beat * 0.66);
        if (noteTime < totalDuration - 0.15) {
          schedulePianoNote(
            ctx,
            dryBus,
            convolver,
            chord.notes[idx],
            noteTime,
            beat * 2.1,
            0.22 - step * 0.015,
            (idx - 1.5) * 0.16
          );
        }
      });

      const melTime1 = t + beat * 1.5;
      if (melTime1 < totalDuration - 0.25) {
        schedulePianoNote(
          ctx,
          dryBus,
          convolver,
          chord.melody[barIndex % chord.melody.length],
          melTime1,
          beat * 2.4,
          0.18,
          0.18
        );
      }

      barIndex++;
    }
    return;
  }

  if (style === 'happy_guitar') {
    const beat = 60 / 108;
    const barDuration = beat * 4;
    const noiseBuffer = createNoiseBuffer(ctx);
    const progression = [
      { bass: 130.81, strum: [196.0, 261.63, 329.63, 392.0, 523.25], pick: [329.63, 392.0, 523.25] },
      { bass: 98.0, strum: [196.0, 246.94, 293.66, 392.0, 493.88], pick: [293.66, 392.0, 493.88] },
      { bass: 110.0, strum: [220.0, 261.63, 329.63, 440.0, 523.25], pick: [329.63, 440.0, 523.25] },
      { bass: 87.31, strum: [174.61, 220.0, 261.63, 349.23, 440.0], pick: [261.63, 349.23, 440.0] },
    ];

    let barIndex = 0;
    for (let t = 0; t < totalDuration; t += barDuration) {
      const chord = progression[barIndex % progression.length];
      const barLen = Math.min(barDuration, totalDuration - t);

      schedulePadChord(ctx, dryBus, convolver, chord.strum.slice(0, 3), t, barLen + 0.1, 0.14, 900);

      const strumOffsets = [0, beat * 1.5, beat * 2.5, beat * 3.0];
      strumOffsets.forEach((offset, sIdx) => {
        const strumStart = t + offset;
        if (strumStart >= totalDuration - 0.08) return;
        const vel = sIdx === 0 ? 0.2 : 0.13;
        chord.strum.forEach((freq, stringIdx) => {
          const noteAt = strumStart + stringIdx * 0.018;
          if (noteAt < totalDuration - 0.06) {
            scheduleGuitarPluck(
              ctx,
              dryBus,
              convolver,
              freq,
              noteAt,
              beat * 1.35,
              vel * (1 - stringIdx * 0.08),
              (stringIdx - 2) * 0.12
            );
          }
        });
      });

      for (let b = 0; b < 4; b++) {
        const bt = t + b * beat;
        if (bt >= totalDuration - 0.06) break;
        if (b === 0 || b === 2) {
          scheduleGuitarPluck(ctx, dryBus, convolver, chord.bass, bt, beat * 1.4, 0.26, -0.1);
        }
        const shakerTime = bt + beat * 0.5;
        if (shakerTime < totalDuration - 0.05) {
          schedulePercussionTick(ctx, dryBus, noiseBuffer, shakerTime, 'shaker', 0.065);
        }
        if (b === 1 || b === 3) {
          const melFreq = chord.pick[(barIndex + b) % chord.pick.length];
          scheduleGuitarPluck(ctx, dryBus, convolver, melFreq, bt, beat * 0.9, 0.16, 0.22);
        }
      }

      barIndex++;
    }
    return;
  }

  if (style === 'news_march') {
    const isBrightPropaganda = containsAnyKeyword(description, [
      'tươi sáng',
      'phấn khởi',
      'rộn ràng',
      'tuyên truyền',
    ]);
    const isGentleAnnouncement = containsAnyKeyword(description, [
      'phát thanh',
      'thông báo',
      'nhẹ nhàng',
    ]);
    const bpm = isGentleAnnouncement ? 96 : isBrightPropaganda ? 112 : 118;
    const beat = 60 / bpm;
    const eighth = beat * 0.5;
    const barDuration = beat * 4;
    const noiseBuffer = createNoiseBuffer(ctx);

    const progression = isBrightPropaganda
      ? [
          { bass: 65.41, pad: [130.81, 196.0, 261.63], arp: [261.63, 329.63, 392.0, 523.25] }, // C major
          { bass: 98.0, pad: [196.0, 246.94, 293.66], arp: [293.66, 392.0, 493.88, 392.0] }, // G major
          { bass: 87.31, pad: [174.61, 220.0, 261.63], arp: [261.63, 349.23, 440.0, 349.23] }, // F major
          { bass: 98.0, pad: [196.0, 246.94, 293.66], arp: [293.66, 392.0, 493.88, 587.33] }, // G major
        ]
      : [
          { bass: 73.42, pad: [146.83, 220.0, 293.66], arp: [293.66, 349.23, 440.0, 349.23] }, // Dm
          { bass: 58.27, pad: [116.54, 174.61, 233.08], arp: [233.08, 293.66, 349.23, 293.66] }, // Bb
          { bass: 65.41, pad: [130.81, 196.0, 261.63], arp: [261.63, 329.63, 392.0, 329.63] }, // C
          { bass: 73.42, pad: [146.83, 220.0, 293.66], arp: [293.66, 440.0, 523.25, 440.0] }, // Dm
        ];

    let barIndex = 0;
    for (let t = 0; t < totalDuration; t += barDuration) {
      const chord = progression[barIndex % progression.length];
      const barLen = Math.min(barDuration, totalDuration - t);

      schedulePadChord(ctx, dryBus, convolver, chord.pad, t, barLen + 0.08, 0.2, 950);

      for (let step = 0; step < 8; step++) {
        const st = t + step * eighth;
        if (st >= totalDuration - 0.05) break;

        const arpFreq = chord.arp[step % chord.arp.length];
        scheduleBroadcastPulseNote(
          ctx,
          dryBus,
          convolver,
          arpFreq,
          st,
          eighth * 0.85,
          step % 2 === 0 ? (isGentleAnnouncement ? 0.14 : 0.19) : 0.11,
          step % 2 === 0 ? -0.18 : 0.18
        );

        if (step === 0 || step === 4) {
          schedulePercussionTick(
            ctx,
            dryBus,
            noiseBuffer,
            st,
            'kick',
            isGentleAnnouncement ? 0.16 : 0.28
          );
          scheduleBroadcastPulseNote(ctx, dryBus, convolver, chord.bass * 2, st, beat * 0.9, 0.21, 0);
        } else if (step === 2 || step === 6) {
          schedulePercussionTick(ctx, dryBus, noiseBuffer, st, 'tick', isGentleAnnouncement ? 0.045 : 0.08);
        } else {
          schedulePercussionTick(ctx, dryBus, noiseBuffer, st, 'shaker', 0.035);
        }
      }

      barIndex++;
    }
    return;
  }

  // Default: calm relaxing ambient soundscape (+ optional gentle rain texture)
  if (containsAnyKeyword(description, ['mưa', 'tiếng mưa'])) {
    scheduleSoftRainLayer(ctx, dryBus, totalDuration);
  }

  const beat = 60 / 72;
  const barDuration = beat * 4;
  const progression = [
    { pad: [174.61, 220.0, 261.63, 329.63], chimes: [523.25, 659.25] },
    { pad: [130.81, 196.0, 246.94, 329.63], chimes: [587.33, 659.25] },
    { pad: [196.0, 246.94, 293.66, 329.63], chimes: [493.88, 587.33] },
    { pad: [164.81, 196.0, 246.94, 293.66], chimes: [440.0, 523.25] },
  ];

  let barIndex = 0;
  for (let t = 0; t < totalDuration; t += barDuration) {
    const chord = progression[barIndex % progression.length];
    const barLen = Math.min(barDuration, totalDuration - t);

    schedulePadChord(ctx, dryBus, convolver, chord.pad, t, barLen + 0.3, 0.28, 760);

    const chime1 = t + beat * 0.5;
    const chime2 = t + beat * 2.5;
    if (chime1 < totalDuration - 0.2) {
      schedulePianoNote(ctx, dryBus, convolver, chord.chimes[0], chime1, beat * 2.2, 0.14, -0.22);
    }
    if (chime2 < totalDuration - 0.2) {
      schedulePianoNote(ctx, dryBus, convolver, chord.chimes[1], chime2, beat * 2.0, 0.12, 0.24);
    }

    barIndex++;
  }
}

function decodeWavFallback(buffer: ArrayBuffer): {
  sampleRate: number;
  channels: Float32Array[];
} | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const readTag = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );

  if (readTag(0) !== 'RIFF' || readTag(8) !== 'WAVE') return null;

  let offset = 12;
  let numChannels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.byteLength) {
    const chunkId = readTag(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    if (chunkId === 'fmt ') {
      numChannels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      bitsPerSample = view.getUint16(offset + 22, true);
    } else if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, buffer.byteLength - dataOffset);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || bitsPerSample !== 16 || numChannels < 1) return null;

  const frameCount = Math.floor(dataSize / (2 * numChannels));
  const channels: Float32Array[] = Array.from(
    { length: numChannels },
    () => new Float32Array(frameCount)
  );

  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const bytePos = dataOffset + (i * numChannels + ch) * 2;
      channels[ch][i] = view.getInt16(bytePos, true) / 32768.0;
    }
  }

  return { sampleRate, channels };
}

async function decodeSpeechToBuffer(
  ctx: OfflineAudioContext,
  wavBytes: ArrayBuffer
): Promise<AudioBuffer> {
  try {
    return await ctx.decodeAudioData(wavBytes.slice(0));
  } catch {
    const parsed = decodeWavFallback(wavBytes);
    if (!parsed) {
      throw new Error('Không thể giải mã dữ liệu giọng nói để trộn nhạc nền.');
    }
    const audioBuf = ctx.createBuffer(
      parsed.channels.length,
      parsed.channels[0].length,
      parsed.sampleRate
    );
    parsed.channels.forEach((chData, idx) => {
      audioBuf.getChannelData(idx).set(chData);
    });
    return audioBuf;
  }
}

export function encodeAudioBufferToWavBlob(audioBuffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, Math.max(1, audioBuffer.numberOfChannels));
  const sampleRate = audioBuffer.sampleRate;
  const frameCount = audioBuffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frameCount * blockAlign;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = numChannels > 1 ? audioBuffer.getChannelData(1) : ch0;

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = ch === 0 ? ch0[i] : ch1[i];
      const limited = Math.abs(sample) > 0.96 ? Math.tanh(sample) : sample;
      const clamped = Math.max(-1, Math.min(1, limited));
      const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export async function mixSpeechWithBackgroundMusic(
  speechWavBlob: Blob,
  options: MixBgmOptions
): Promise<Blob> {
  const speechArrayBuffer = await speechWavBlob.arrayBuffer();

  const probeCtx = createOfflineContext(1, 1, SAMPLE_RATE);
  const speechBuffer = await decodeSpeechToBuffer(probeCtx, speechArrayBuffer);

  const speechDuration = Math.max(0.1, speechBuffer.duration);
  const totalDuration = INTRO_SECONDS + speechDuration + OUTRO_SECONDS;
  const totalFrames = Math.ceil(totalDuration * SAMPLE_RATE);

  const offlineCtx = createOfflineContext(2, totalFrames, SAMPLE_RATE);

  const speechSource = offlineCtx.createBufferSource();
  speechSource.buffer = speechBuffer;
  const speechGain = offlineCtx.createGain();
  speechGain.gain.setValueAtTime(1.0, 0);
  speechSource.connect(speechGain);
  speechGain.connect(offlineCtx.destination);
  speechSource.start(INTRO_SECONDS);

  const clampedVol = Math.max(0, Math.min(100, options.volumePercent));
  const bgmTargetGain = (clampedVol / 100) * 1.15;

  if (bgmTargetGain > 0.001) {
    const bgmInputBus = offlineCtx.createGain();
    bgmInputBus.gain.setValueAtTime(1.0, 0);

    const clarityEq = offlineCtx.createBiquadFilter();
    clarityEq.type = 'peaking';
    clarityEq.frequency.setValueAtTime(1850, 0);
    clarityEq.Q.setValueAtTime(0.8, 0);
    clarityEq.gain.setValueAtTime(-2.5, 0);

    const bgmEnvelope = offlineCtx.createGain();
    const introFadeInEnd = 0.45;
    const speechEnd = INTRO_SECONDS + speechDuration;

    bgmEnvelope.gain.setValueAtTime(0.0001, 0);
    bgmEnvelope.gain.linearRampToValueAtTime(bgmTargetGain * 1.25, introFadeInEnd);
    bgmEnvelope.gain.setValueAtTime(bgmTargetGain * 1.25, INTRO_SECONDS - 0.3);
    bgmEnvelope.gain.linearRampToValueAtTime(bgmTargetGain, INTRO_SECONDS + 0.15);
    bgmEnvelope.gain.setValueAtTime(bgmTargetGain, speechEnd);
    bgmEnvelope.gain.linearRampToValueAtTime(0.0001, totalDuration - 0.04);
    bgmEnvelope.gain.linearRampToValueAtTime(0, totalDuration);

    bgmInputBus.connect(clarityEq);
    clarityEq.connect(bgmEnvelope);
    bgmEnvelope.connect(offlineCtx.destination);

    const style = detectBgmStyle(options.description, options.speechText);
    scheduleProceduralBgm(offlineCtx, bgmInputBus, style, totalDuration, options.description);
  }

  const renderedBuffer = await offlineCtx.startRendering();
  return encodeAudioBufferToWavBlob(renderedBuffer);
}
