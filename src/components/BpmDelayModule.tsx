import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, Mic, MicOff, RotateCcw } from 'lucide-react';
import { audioEngine } from '../audio/audioEngine';

const MIN_DISPLAY_BPM = 50;
const MAX_DISPLAY_BPM = 220;

const AC_MIN_BPM = 75;
const AC_MAX_BPM = 165;
const AC_STEP_BPM = 0.5;
const AC_PERCEPTUAL_CENTER_BPM = 115;
const AC_PERCEPTUAL_SIGMA_BPM = 38;

const ENVELOPE_WINDOW_MS = 5000;
const ENVELOPE_TARGET_HZ = 60;
const ENVELOPE_SAMPLES = (ENVELOPE_WINDOW_MS / 1000) * ENVELOPE_TARGET_HZ;
const ESTIMATE_INTERVAL_MS = 500;
const LED_DEBOUNCE_MS = 200;
const EQ_BAR_COUNT = 21;
const EQ_HEIGHT_CLASSES = [
  'h-[3px]',
  'h-1.5',
  'h-2',
  'h-2.5',
  'h-3.5',
  'h-4',
  'h-5',
  'h-6',
] as const;

type DetectionMode = 'dynamic' | 'bass' | 'attack';

const DETECTION_MODES: Record<
  DetectionMode,
  {
    label: string;
    shortLabel: string;
    rangeLabel: string;
  }
> = {
  dynamic: {
    label: 'Dinámico / Total',
    shortLabel: 'Dinámico',
    rangeLabel: '60–4000 Hz',
  },
  bass: {
    label: 'Solo Graves',
    shortLabel: 'Graves',
    rangeLabel: '60–200 Hz',
  },
  attack: {
    label: 'Ataque / Transitorios',
    shortLabel: 'Ataque',
    rangeLabel: '1000–4000 Hz',
  },
};

interface EnvelopePoint {
  t: number;
  v: number;
}

interface BpmDelayModuleProps {
  onStatusChange?: (status: string) => void;
  onSendToMetronome?: (bpmValue: number) => void;
}

function clampDisplayBpm(value: number): number {
  return Math.min(MAX_DISPLAY_BPM, Math.max(MIN_DISPLAY_BPM, Math.round(value * 10) / 10));
}

function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeTapConfidence(intervals: number[]): number {
  if (intervals.length < 2) return 0;
  const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
  if (mean <= 0) return 0;
  const variance =
    intervals.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / intervals.length;
  const cv = Math.sqrt(variance) / mean;
  const stability = Math.max(0, Math.min(1, 1 - cv / 0.25));
  const countWeight = Math.min(1, intervals.length / 6);
  return Math.round(stability * countWeight * 100);
}

function resampleEnvelopeUniform(
  points: EnvelopePoint[],
  endTimeMs: number
): Float32Array | null {
  if (points.length < 40) return null;
  const startTimeMs = endTimeMs - ENVELOPE_WINDOW_MS;
  const dt = 1000 / ENVELOPE_TARGET_HZ;
  const out = new Float32Array(ENVELOPE_SAMPLES);

  let pIdx = 0;
  for (let i = 0; i < ENVELOPE_SAMPLES; i++) {
    const targetT = startTimeMs + i * dt;
    while (pIdx + 1 < points.length && points[pIdx + 1].t < targetT) {
      pIdx++;
    }
    if (targetT <= points[0].t) {
      out[i] = 0;
    } else if (pIdx + 1 >= points.length) {
      out[i] = points[points.length - 1].v;
    } else {
      const p0 = points[pIdx];
      const p1 = points[pIdx + 1];
      const span = p1.t - p0.t;
      const frac = span > 0 ? (targetT - p0.t) / span : 0;
      out[i] = p0.v + (p1.v - p0.v) * frac;
    }
  }
  return out;
}

function estimateBpmAutocorrelation(
  env: Float32Array,
  minEnergyStdFloor: number
): { bpm: number; confidence: number } | null {
  const n = env.length;

  let mean = 0;
  for (let i = 0; i < n; i++) mean += env[i];
  mean /= n;

  const centered = new Float32Array(n);
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    centered[i] = Math.max(0, env[i] - mean * 0.85);
  }

  let cMean = 0;
  for (let i = 0; i < n; i++) cMean += centered[i];
  cMean /= n;
  for (let i = 0; i < n; i++) {
    centered[i] -= cMean;
    sumSq += centered[i] * centered[i];
  }

  const std = Math.sqrt(sumSq / n);
  if (std < minEnergyStdFloor) {
    return null;
  }

  let bestScore = -Infinity;
  let bestBpm = 120;
  let bestRawCorr = 0;

  for (let candidateBpm = AC_MIN_BPM; candidateBpm <= AC_MAX_BPM + 0.001; candidateBpm += AC_STEP_BPM) {
    const lag = (60 / candidateBpm) * ENVELOPE_TARGET_HZ;
    const lagFloor = Math.floor(lag);
    const lagFrac = lag - lagFloor;

    let dot = 0;
    let normA = 0;
    let normB = 0;
    const startIdx = lagFloor + 1;

    for (let t = startIdx; t < n; t++) {
      const x = centered[t];
      const y0 = centered[t - lagFloor];
      const y1 = centered[t - lagFloor - 1];
      const y = y0 + (y1 - y0) * lagFrac;
      dot += x * y;
      normA += x * x;
      normB += y * y;
    }

    const denom = Math.sqrt(normA * normB);
    const rawCorr = denom > 1e-8 ? dot / denom : 0;

    const dist = (candidateBpm - AC_PERCEPTUAL_CENTER_BPM) / AC_PERCEPTUAL_SIGMA_BPM;
    const gaussianWeight = 0.4 + 0.6 * Math.exp(-0.5 * dist * dist);

    const weightedScore = rawCorr * gaussianWeight;
    if (weightedScore > bestScore) {
      bestScore = weightedScore;
      bestBpm = candidateBpm;
      bestRawCorr = rawCorr;
    }
  }

  if (bestRawCorr < 0.08) {
    return null;
  }

  const confidence = Math.max(0, Math.min(100, Math.round(bestRawCorr * 145)));
  return { bpm: bestBpm, confidence };
}

export const BpmDelayModule: React.FC<BpmDelayModuleProps> = ({
  onStatusChange,
  onSendToMetronome,
}) => {
  const [bpm, setBpm] = useState<number | null>(120);
  const [detectionMode, setDetectionMode] = useState<DetectionMode>('dynamic');
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [sensitivity, setSensitivity] = useState(60);
  const [beatFlash, setBeatFlash] = useState(false);
  const [signalLevel, setSignalLevel] = useState(0);
  const [eqBars, setEqBars] = useState<number[]>(() => Array(EQ_BAR_COUNT).fill(0));
  const [confidence, setConfidence] = useState(0);
  const [tapCount, setTapCount] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const eqBarsSmoothRef = useRef<number[]>(Array(EQ_BAR_COUNT).fill(0));

  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const sensitivityRef = useRef(sensitivity);
  sensitivityRef.current = sensitivity;

  const detectionModeRef = useRef<DetectionMode>(detectionMode);
  detectionModeRef.current = detectionMode;

  const displayFactorRef = useRef<number>(1);
  const bpmEstimatesRef = useRef<number[]>([]);
  const tapTimesRef = useRef<number[]>([]);
  const flashTimeoutRef = useRef<number | null>(null);

  const rafRef = useRef<number | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);

  useEffect(() => {
    if (!modeMenuOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (modeMenuRef.current && !modeMenuRef.current.contains(e.target as Node)) {
        setModeMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [modeMenuOpen]);

  const triggerLedFlash = useCallback(() => {
    setBeatFlash(true);
    if (flashTimeoutRef.current !== null) {
      window.clearTimeout(flashTimeoutRef.current);
    }
    flashTimeoutRef.current = window.setTimeout(() => {
      setBeatFlash(false);
    }, 95);
  }, []);

  const stopListening = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (sourceRef.current) {
      try {
        sourceRef.current.disconnect();
      } catch {
        // Ignore disconnect error
      }
      sourceRef.current = null;
    }
    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {
        // Ignore disconnect error
      }
      analyserRef.current = null;
    }
    audioEngine.stopMicrophone();
    eqBarsSmoothRef.current.fill(0);
    setIsListening(false);
    setSignalLevel(0);
    setEqBars(Array(EQ_BAR_COUNT).fill(0));
    setBeatFlash(false);
    onStatusChange?.('En espera');
  }, [onStatusChange]);

  useEffect(() => {
    const unregister = audioEngine.registerCleanup(stopListening);
    return () => {
      unregister();
      stopListening();
      if (flashTimeoutRef.current !== null) {
        window.clearTimeout(flashTimeoutRef.current);
      }
    };
  }, [stopListening]);

  const startListening = async () => {
    setErrorMsg(null);
    try {
      const { ctx, stream } = await audioEngine.requestMicrophoneStream();

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.2;

      source.connect(analyser);

      sourceRef.current = source;
      analyserRef.current = analyser;

      bpmEstimatesRef.current = [];
      displayFactorRef.current = 1;
      setTapCount(0);
      setConfidence(0);
      setIsListening(true);
      onStatusChange?.('Escuchando');

      const binCount = analyser.frequencyBinCount;
      const freqData = new Float32Array(binCount);
      const prevMag = new Float32Array(binCount);
      let hasPrevFrame = false;

      const hzToBin = (hz: number) =>
        Math.max(1, Math.min(binCount - 1, Math.round((hz * analyser.fftSize) / ctx.sampleRate)));

      const b60 = hzToBin(60);
      const b200 = hzToBin(200);
      const b1000 = hzToBin(1000);
      const b4000 = hzToBin(4000);

      const envelopeBuffer: EnvelopePoint[] = [];
      const ledWindowFlux: number[] = [];
      const MAX_LED_WINDOW = 90;

      const startTime = performance.now();
      let lastEstimateTime = startTime;
      let lastLedFlashTime = 0;
      let prevOnset = 0;
      let wasLedHigh = false;

      const analyzeFrame = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getFloatFrequencyData(freqData);

        let sumBassFlux = 0;
        let sumMidBridgeFlux = 0;
        let sumAttackFlux = 0;

        let totalEnergy = 0;
        let totalBins = 0;
        const mode = detectionModeRef.current;

        for (let i = b60; i <= b4000; i++) {
          const db = Number.isFinite(freqData[i]) ? Math.max(-100, freqData[i]) : -100;
          const linear = Math.pow(10, db / 20);
          const mag = Math.log1p(1200 * linear);

          const positiveDiff = hasPrevFrame ? Math.max(0, mag - prevMag[i]) : 0;
          prevMag[i] = mag;

          if (i <= b200) {
            sumBassFlux += positiveDiff;
          } else if (i < b1000) {
            sumMidBridgeFlux += positiveDiff;
          } else {
            sumAttackFlux += positiveDiff;
          }

          if (
            (mode === 'dynamic' && i >= b60 && i <= b4000) ||
            (mode === 'bass' && i >= b60 && i <= b200) ||
            (mode === 'attack' && i >= b1000 && i <= b4000)
          ) {
            totalEnergy += mag;
            totalBins++;
          }
        }
        hasPrevFrame = true;

        const bassFlux = sumBassFlux / Math.max(1, b200 - b60 + 1);
        const bridgeFlux = sumMidBridgeFlux / Math.max(1, b1000 - b200 - 1);
        const attackFlux = sumAttackFlux / Math.max(1, b4000 - b1000 + 1);

        let onsetStrength = 0;
        if (mode === 'dynamic') {
          onsetStrength = bassFlux * 1.45 + bridgeFlux * 0.5 + attackFlux * 1.3;
        } else if (mode === 'bass') {
          onsetStrength = bassFlux * 2.4;
        } else {
          onsetStrength = attackFlux * 2.5;
        }

        const now = performance.now();

        envelopeBuffer.push({ t: now, v: onsetStrength });
        const cutoff = now - (ENVELOPE_WINDOW_MS + 150);
        while (envelopeBuffer.length > 0 && envelopeBuffer[0].t < cutoff) {
          envelopeBuffer.shift();
        }

        const avgBandMag = totalBins > 0 ? totalEnergy / totalBins : 0;
        const meterVal = Math.min(100, Math.round(avgBandMag * 28 + onsetStrength * 36));
        setSignalLevel(meterVal);

        const eqLowBin = mode === 'attack' ? b1000 : b60;
        const eqHighBin = mode === 'bass' ? b200 : b4000;
        const eqSpan = Math.max(1, eqHighBin - eqLowBin);
        const smoothBars = eqBarsSmoothRef.current;

        for (let barIdx = 0; barIdx < EQ_BAR_COUNT; barIdx++) {
          const t0 = barIdx / EQ_BAR_COUNT;
          const t1 = (barIdx + 1) / EQ_BAR_COUNT;
          const startBin = Math.min(
            eqHighBin,
            eqLowBin + Math.floor(Math.pow(t0, 1.35) * eqSpan)
          );
          const endBin = Math.max(
            startBin,
            Math.min(eqHighBin, eqLowBin + Math.floor(Math.pow(t1, 1.35) * eqSpan))
          );

          let bandPeak = 0;
          for (let b = startBin; b <= endBin; b++) {
            if (prevMag[b] > bandPeak) {
              bandPeak = prevMag[b];
            }
          }
          const targetBar = Math.min(100, Math.max(0, bandPeak * 26 + onsetStrength * 18));
          smoothBars[barIdx] = smoothBars[barIdx] * 0.52 + targetBar * 0.48;
        }
        setEqBars([...smoothBars]);

        ledWindowFlux.push(onsetStrength);
        if (ledWindowFlux.length > MAX_LED_WINDOW) {
          ledWindowFlux.shift();
        }
        const meanLed =
          ledWindowFlux.reduce((acc, val) => acc + val, 0) / ledWindowFlux.length;
        const varLed =
          ledWindowFlux.reduce((acc, val) => acc + (val - meanLed) * (val - meanLed), 0) /
          ledWindowFlux.length;
        const stdLed = Math.sqrt(varLed);

        const sensNorm = sensitivityRef.current / 100;
        const ledStdMult = 2.1 - sensNorm * 1.3;
        const ledMinFloor = 0.25 - sensNorm * 0.19;
        const ledThreshold = Math.max(ledMinFloor, meanLed + ledStdMult * stdLed);

        if (
          onsetStrength > ledThreshold &&
          onsetStrength >= prevOnset * 0.9 &&
          !wasLedHigh &&
          now - lastLedFlashTime >= LED_DEBOUNCE_MS
        ) {
          wasLedHigh = true;
          lastLedFlashTime = now;
          triggerLedFlash();
        } else if (onsetStrength < ledThreshold * 0.72) {
          wasLedHigh = false;
        }
        prevOnset = onsetStrength;

        if (now - startTime >= 2200 && now - lastEstimateTime >= ESTIMATE_INTERVAL_MS) {
          lastEstimateTime = now;
          const uniformEnv = resampleEnvelopeUniform(envelopeBuffer, now);
          if (uniformEnv) {
            const minEnvStd = 0.065 - sensNorm * 0.048;
            const result = estimateBpmAutocorrelation(uniformEnv, minEnvStd);
            if (result) {
              const estimates = bpmEstimatesRef.current;
              estimates.push(result.bpm);
              if (estimates.length > 5) {
                estimates.shift();
              }

              const medianBpm = computeMedian(estimates);
              setBpm(clampDisplayBpm(medianBpm * displayFactorRef.current));
              setConfidence(result.confidence);
            } else {
              setConfidence((prev) => Math.max(0, Math.round(prev * 0.6)));
            }
          }
        }

        rafRef.current = requestAnimationFrame(analyzeFrame);
      };

      rafRef.current = requestAnimationFrame(analyzeFrame);
    } catch (err) {
      stopListening();
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'No se pudo acceder al micrófono. Verifica los permisos del navegador.'
      );
    }
  };

  const handleToggleMic = () => {
    if (isListening) {
      stopListening();
    } else {
      void startListening();
    }
  };

  const handleTapTempo = () => {
    const now = performance.now();
    const taps = tapTimesRef.current;

    if (taps.length > 0 && now - taps[taps.length - 1] > 2400) {
      tapTimesRef.current = [now];
      setTapCount(1);
      setConfidence(0);
      triggerLedFlash();
      return;
    }

    taps.push(now);
    if (taps.length > 11) {
      taps.shift();
    }
    setTapCount(taps.length);
    triggerLedFlash();

    if (taps.length >= 2) {
      const intervals: number[] = [];
      for (let i = 1; i < taps.length; i++) {
        intervals.push(taps[i] - taps[i - 1]);
      }
      const avgMs = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      displayFactorRef.current = 1;
      setBpm(clampDisplayBpm(60000 / avgMs));
      setConfidence(computeTapConfidence(intervals));
    }
  };

  const handleAdjustFactor = (factor: 0.5 | 2) => {
    const nextFactor = displayFactorRef.current * factor;
    if (nextFactor >= 0.5 && nextFactor <= 2) {
      displayFactorRef.current = nextFactor;
    }
    setBpm((prev) => {
      if (prev === null) return null;
      return clampDisplayBpm(prev * factor);
    });
  };

  const handleReset = () => {
    bpmEstimatesRef.current = [];
    tapTimesRef.current = [];
    displayFactorRef.current = 1;
    setTapCount(0);
    setConfidence(0);
    setBpm(null);
    setBeatFlash(false);
  };

  const activeModeConfig = DETECTION_MODES[detectionMode];

  return (
    <section className="flex min-h-0 flex-1 flex-col justify-between gap-2 rounded-2xl border border-[#1E2421] bg-[#101312] p-3 sm:gap-3 sm:p-4">
      {/* Single-Line Header: Title Left + Mode Pill Dropdown Right */}
      <div className="flex shrink-0 items-center justify-between gap-2">
        <h2 className="font-editorial text-xl tracking-wide text-white whitespace-nowrap sm:text-2xl">
          Detector BPM
        </h2>

        <div ref={modeMenuRef} className="relative">
          <button
            type="button"
            onClick={() => setModeMenuOpen((o) => !o)}
            aria-expanded={modeMenuOpen}
            className={`flex h-[32px] items-center gap-1.5 rounded-full border px-3 text-xs font-normal transition-colors whitespace-nowrap ${
              modeMenuOpen
                ? 'border-[#10B981] bg-[#10B981]/15 text-[#10B981]'
                : 'border-[#1E2421] bg-[#080A09] text-white hover:border-[#10B981]/50'
            }`}
          >
            <span>
              Modo: <span className="text-[#10B981]">{activeModeConfig.shortLabel}</span>
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                modeMenuOpen ? 'rotate-180 text-[#10B981]' : 'text-[#6B7280]'
              }`}
            />
          </button>

          {modeMenuOpen && (
            <div className="absolute right-0 top-full z-50 mt-1.5 w-64 rounded-2xl border border-[#10B981]/40 bg-[#101312] p-2 shadow-[0_16px_48px_rgba(0,0,0,0.9)]">
              {(['dynamic', 'bass', 'attack'] as DetectionMode[]).map((mode) => {
                const isSelected = detectionMode === mode;
                const cfg = DETECTION_MODES[mode];
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => {
                      setDetectionMode(mode);
                      bpmEstimatesRef.current = [];
                      setConfidence(0);
                      setModeMenuOpen(false);
                    }}
                    className={`flex min-h-[42px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                      isSelected
                        ? 'bg-[#10B981]/15 font-semibold text-[#10B981]'
                        : 'text-neutral-200 hover:bg-[#080A09]'
                    }`}
                  >
                    <span>{cfg.label}</span>
                    <span className="font-mono-tabular text-[10px] text-[#6B7280]">
                      {cfg.rangeLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Studio Premium BPM Readout Visor */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center rounded-xl border border-emerald-500/30 bg-[linear-gradient(180deg,rgba(16,185,129,0.08)_0%,rgba(5,6,6,0.95)_100%)] px-3 py-3">
        <div className="flex items-center justify-center gap-3">
          <div className="font-editorial text-[4.5rem] leading-none tracking-tight text-white drop-shadow-[0_0_18px_rgba(16,185,129,0.35)] sm:text-[5.25rem]">
            {bpm !== null ? bpm.toFixed(1) : '---.-'}
          </div>

          <span
            aria-label={beatFlash ? 'Pulso detectado' : 'Indicador de pulso'}
            className={`h-3.5 w-3.5 rounded-full border transition-all duration-75 ${
              beatFlash
                ? 'scale-125 border-[#10B981] bg-[#10B981] shadow-[0_0_16px_#10B981]'
                : isListening
                  ? 'border-[#10B981]/60 bg-[#10B981]/20'
                  : 'border-[#1E2421] bg-[#101312]'
            }`}
          />
        </div>

        <div className="mt-1 flex items-center gap-2 text-[11px] font-light text-[#9CA3AF]">
          <span>
            BPM ·{' '}
            {tapCount > 0
              ? `${tapCount} ${tapCount === 1 ? 'toque' : 'toques'}`
              : isListening
                ? `Confianza ${confidence}%`
                : activeModeConfig.rangeLabel}
          </span>
        </div>

        {/* Minimalist Emerald Waveform / Equalizer Visualizer */}
        <div className="mt-2.5 w-full">
          <div
            aria-hidden="true"
            className="flex h-6 w-full items-center justify-between gap-1 px-0.5"
          >
            {eqBars.map((val, idx) => {
              const levelIdx = isListening
                ? Math.min(
                    EQ_HEIGHT_CLASSES.length - 1,
                    Math.max(0, Math.round((val / 100) * (EQ_HEIGHT_CLASSES.length - 1)))
                  )
                : 0;
              const isHot = isListening && val > 58;
              const isActiveBar = isListening && val > 8;
              return (
                <span
                  key={idx}
                  className={`flex-1 rounded-full transition-all duration-75 ${EQ_HEIGHT_CLASSES[levelIdx]} ${
                    isHot
                      ? 'bg-[#34D399] shadow-[0_0_8px_rgba(16,185,129,0.65)]'
                      : isActiveBar
                        ? 'bg-[#10B981]'
                        : 'bg-[#10B981]/20'
                  }`}
                />
              );
            })}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-[#6B7280] sm:text-[11px]">
            <span className="truncate">
              Nivel {activeModeConfig.rangeLabel} ·{' '}
              <span className="font-mono-tabular text-[#10B981]">{signalLevel}%</span>
            </span>

            {onSendToMetronome && (
              <button
                type="button"
                disabled={bpm === null}
                onClick={() => bpm !== null && onSendToMetronome(Math.round(bpm))}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/45 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-[#34D399] transition-all hover:bg-emerald-500/25 active:scale-95 disabled:pointer-events-none disabled:opacity-40 whitespace-nowrap"
              >
                <span>Enviar al Metrónomo</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              </button>
            )}
          </div>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="shrink-0 rounded-xl border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs font-light text-red-200"
        >
          {errorMsg}
        </div>
      )}

      {/* Single-Line Utility Row (/2, x2, Reiniciar) + Compact Sensitivity Slider */}
      <div className="flex shrink-0 flex-col gap-1.5 rounded-xl border border-[#1E2421] bg-[#080A09] px-3 py-2">
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => handleAdjustFactor(0.5)}
            disabled={bpm === null}
            aria-label="Dividir BPM a la mitad"
            className="flex h-[34px] items-center justify-center rounded-lg border border-[#1E2421] bg-[#101312] font-mono-tabular text-xs font-normal text-white transition-colors hover:border-[#10B981]/60 hover:text-[#10B981] active:scale-95 disabled:opacity-40"
          >
            /2
          </button>
          <button
            type="button"
            onClick={() => handleAdjustFactor(2)}
            disabled={bpm === null}
            aria-label="Multiplicar BPM por dos"
            className="flex h-[34px] items-center justify-center rounded-lg border border-[#1E2421] bg-[#101312] font-mono-tabular text-xs font-normal text-white transition-colors hover:border-[#10B981]/60 hover:text-[#10B981] active:scale-95 disabled:opacity-40"
          >
            ×2
          </button>
          <button
            type="button"
            onClick={handleReset}
            aria-label="Reiniciar BPM"
            className="flex h-[34px] items-center justify-center gap-1.5 rounded-lg border border-[#1E2421] bg-[#101312] text-xs font-normal text-neutral-300 transition-colors hover:border-white/30 hover:text-white active:scale-95"
          >
            <RotateCcw className="h-3.5 w-3.5 text-[#6B7280]" />
            <span>Reiniciar</span>
          </button>
        </div>

        <div className="flex flex-col gap-0.5">
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="bpm-sensitivity" className="font-light text-neutral-300">
              Sensibilidad
            </label>
            <span className="font-mono-tabular font-normal text-[#10B981]">
              {sensitivity}%
            </span>
          </div>
          <input
            id="bpm-sensitivity"
            type="range"
            min={10}
            max={100}
            value={sensitivity}
            onChange={(e) => setSensitivity(Number(e.target.value))}
            className="studio-slider w-full"
          />
          <div
            aria-hidden="true"
            className="-mt-0.5 flex items-center justify-between px-2"
          >
            {Array.from({ length: 13 }).map((_, i) => (
              <span
                key={i}
                className={
                  i % 6 === 0
                    ? 'h-1.5 w-px bg-[#10B981]/50'
                    : 'h-1 w-px bg-[#1E2421]'
                }
              />
            ))}
          </div>
        </div>
      </div>

      {/* Bottom Action Row: 60% Escuchar/Detener | 40% TAP */}
      <div className="flex shrink-0 items-center gap-2.5">
        <button
          type="button"
          onClick={handleToggleMic}
          className={`flex h-[42px] w-[60%] items-center justify-center gap-2 rounded-xl border px-4 text-sm font-medium transition-all active:scale-[0.98] whitespace-nowrap ${
            isListening
              ? 'border-red-500/50 bg-[#080A09] text-red-300 hover:bg-red-950/30'
              : 'border-[#10B981] bg-[#10B981] text-[#050606] hover:bg-[#34D399]'
          }`}
        >
          {isListening ? (
            <>
              <MicOff className="h-4 w-4 shrink-0" />
              <span>Detener</span>
            </>
          ) : (
            <>
              <Mic className="h-4 w-4 shrink-0 text-[#050606]" />
              <span>Escuchar</span>
            </>
          )}
        </button>

        <button
          type="button"
          onPointerDown={handleTapTempo}
          className="flex h-[42px] w-[40%] items-center justify-center rounded-xl border border-white/25 bg-[#080A09] px-3 text-sm font-medium tracking-wider text-white transition-all hover:border-white/50 active:scale-[0.97] active:border-[#10B981] active:bg-[#10B981]/10 whitespace-nowrap"
        >
          TAP
        </button>
      </div>
    </section>
  );
};
