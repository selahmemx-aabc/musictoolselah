import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, Mic, MicOff, Minus, Plus, RotateCcw } from 'lucide-react';
import { audioEngine } from '../audio/audioEngine';
import {
  DetectedPitch,
  detectPitchAutocorrelation,
  frequencyToNote,
  midiToNote,
} from '../audio/pitchDetection';

const MIN_REF_HZ = 432;
const MAX_REF_HZ = 445;

type TranspositionId = 'C' | 'Bb' | 'Eb' | 'F';

interface TranspositionOption {
  id: TranspositionId;
  shortLabel: string;
  title: string;
  instruments: string;
  semitones: number;
}

const TRANSPOSITIONS: TranspositionOption[] = [
  {
    id: 'C',
    shortLabel: 'C',
    title: 'C (Concierto)',
    instruments: 'Guitarra, bajo, piano, voz, flauta',
    semitones: 0,
  },
  {
    id: 'Bb',
    shortLabel: 'Bb',
    title: 'Bb (Si♭)',
    instruments: 'Trompeta, clarinete, saxofón tenor/soprano',
    semitones: 2,
  },
  {
    id: 'Eb',
    shortLabel: 'Eb',
    title: 'Eb (Mi♭)',
    instruments: 'Saxofón alto, saxofón barítono',
    semitones: -3,
  },
  {
    id: 'F',
    shortLabel: 'F',
    title: 'F (Fa)',
    instruments: 'Corno francés, corno inglés',
    semitones: 7,
  },
];

interface TunerModuleProps {
  onStatusChange?: (status: string) => void;
}

export const TunerModule: React.FC<TunerModuleProps> = ({ onStatusChange }) => {
  const [isActive, setIsActive] = useState(false);
  const [referenceA4, setReferenceA4] = useState(440);
  const [transpositionId, setTranspositionId] = useState<TranspositionId>('C');
  const [openMenu, setOpenMenu] = useState<'transposition' | 'reference' | null>(null);
  const [pitch, setPitch] = useState<DetectedPitch | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const headerMenusRef = useRef<HTMLDivElement | null>(null);
  const refA4Current = useRef(referenceA4);
  refA4Current.current = referenceA4;

  const smoothedFreqRef = useRef<number | null>(null);
  const lastSignalTimeRef = useRef<number>(0);

  const rafRef = useRef<number | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);

  useEffect(() => {
    if (!openMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (headerMenusRef.current && !headerMenusRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [openMenu]);

  const stopTuner = useCallback(() => {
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
    smoothedFreqRef.current = null;
    setIsActive(false);
    setPitch(null);
    onStatusChange?.('En espera');
  }, [onStatusChange]);

  useEffect(() => {
    const unregister = audioEngine.registerCleanup(stopTuner);
    return () => {
      unregister();
      stopTuner();
    };
  }, [stopTuner]);

  const startTuner = async () => {
    setErrorMsg(null);
    try {
      const { ctx, stream } = await audioEngine.requestMicrophoneStream();

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;

      source.connect(analyser);

      sourceRef.current = source;
      analyserRef.current = analyser;
      smoothedFreqRef.current = null;
      lastSignalTimeRef.current = performance.now();
      setIsActive(true);
      onStatusChange?.('Escuchando');

      const buffer = new Float32Array(analyser.fftSize);

      const updatePitch = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getFloatTimeDomainData(buffer);

        const detected = detectPitchAutocorrelation(buffer, ctx.sampleRate);
        const now = performance.now();

        if (detected) {
          lastSignalTimeRef.current = now;
          const prev = smoothedFreqRef.current;

          if (
            prev === null ||
            Math.abs(Math.log2(detected.frequency / prev)) > 0.08
          ) {
            smoothedFreqRef.current = detected.frequency;
          } else {
            smoothedFreqRef.current = prev * 0.72 + detected.frequency * 0.28;
          }

          const mapped = frequencyToNote(
            smoothedFreqRef.current,
            refA4Current.current,
            detected.clarity
          );
          setPitch(mapped);
        } else if (now - lastSignalTimeRef.current > 700) {
          smoothedFreqRef.current = null;
          setPitch(null);
        }

        rafRef.current = requestAnimationFrame(updatePitch);
      };

      rafRef.current = requestAnimationFrame(updatePitch);
    } catch (err) {
      stopTuner();
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'No se pudo acceder al micrófono para el afinador.'
      );
    }
  };

  const handleToggleTuner = () => {
    if (isActive) {
      stopTuner();
    } else {
      void startTuner();
    }
  };

  const activeTransposition =
    TRANSPOSITIONS.find((t) => t.id === transpositionId) ?? TRANSPOSITIONS[0];
  const isTransposed = activeTransposition.semitones !== 0;

  const displayedNote = pitch
    ? midiToNote(pitch.midi + activeTransposition.semitones)
    : null;
  const concertNote = pitch ? midiToNote(pitch.midi, isTransposed) : null;

  const clampedCents = pitch ? Math.max(-50, Math.min(50, pitch.cents)) : 0;
  const isInTune = pitch !== null && Math.abs(pitch.cents) <= 3;
  const isClose = pitch !== null && Math.abs(pitch.cents) > 3 && Math.abs(pitch.cents) <= 15;
  const needlePercent = 50 + (clampedCents / 50) * 50;

  const tuningStatusText = !isActive
    ? 'Toca Activar para medir'
    : pitch === null
      ? 'Escuchando nota...'
      : isInTune
        ? 'Afinado (±3 cents)'
        : pitch.cents < 0
          ? 'Bemol · Sube la afinación'
          : 'Sostenido · Baja la afinación';

  return (
    <section className="flex min-h-0 flex-1 flex-col justify-between gap-2 rounded-2xl border border-[#1E2421] bg-[#101312] p-3 sm:gap-3 sm:p-4">
      {/* Single-Line Header: Title Left + Transposition & A4 Calibration Pills Right */}
      <div
        ref={headerMenusRef}
        className="relative flex shrink-0 items-center justify-between gap-2"
      >
        <h2 className="font-editorial shrink-0 text-xl tracking-wide text-white whitespace-nowrap sm:text-2xl">
          Afinador
        </h2>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Transposition Selector Pill */}
          <button
            type="button"
            onClick={() =>
              setOpenMenu((m) => (m === 'transposition' ? null : 'transposition'))
            }
            aria-expanded={openMenu === 'transposition'}
            className={`flex h-[32px] items-center gap-1 rounded-full border px-2.5 text-[11px] font-normal transition-colors whitespace-nowrap sm:px-3 sm:text-xs ${
              isTransposed || openMenu === 'transposition'
                ? 'border-[#10B981] bg-[#10B981]/15 text-white'
                : 'border-[#1E2421] bg-[#080A09] text-white hover:border-[#10B981]/50'
            }`}
          >
            <span className="font-mono-tabular">
              Tono:{' '}
              <span className={isTransposed ? 'text-[#10B981]' : 'text-white'}>
                {activeTransposition.shortLabel}
              </span>
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                openMenu === 'transposition'
                  ? 'rotate-180 text-[#10B981]'
                  : isTransposed
                    ? 'text-[#10B981]'
                    : 'text-[#6B7280]'
              }`}
            />
          </button>

          {/* A4 Calibration Pill */}
          <button
            type="button"
            onClick={() =>
              setOpenMenu((m) => (m === 'reference' ? null : 'reference'))
            }
            aria-expanded={openMenu === 'reference'}
            className={`flex h-[32px] items-center gap-1 rounded-full border px-2.5 text-[11px] font-normal transition-colors whitespace-nowrap sm:px-3 sm:text-xs ${
              openMenu === 'reference'
                ? 'border-[#10B981] bg-[#10B981]/15 text-[#10B981]'
                : 'border-[#1E2421] bg-[#080A09] text-white hover:border-[#10B981]/50'
            }`}
          >
            <span className="font-mono-tabular">
              A4: <span className="text-[#10B981]">{referenceA4} Hz</span>
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                openMenu === 'reference' ? 'rotate-180 text-[#10B981]' : 'text-[#6B7280]'
              }`}
            />
          </button>
        </div>

        {/* Transposition Dropdown Menu */}
        {openMenu === 'transposition' && (
          <div className="absolute right-0 top-full z-50 mt-1.5 w-full max-w-[320px] rounded-2xl border border-[#10B981]/40 bg-[#101312] p-2.5 shadow-[0_16px_48px_rgba(0,0,0,0.9)]">
            <div className="mb-1.5 flex items-center justify-between px-1.5">
              <span className="font-display text-xs font-semibold text-white">
                Transposición
              </span>
              <span className="font-mono-tabular text-[10px] text-[#6B7280]">
                Nota escrita
              </span>
            </div>

            <div className="flex flex-col gap-1">
              {TRANSPOSITIONS.map((opt) => {
                const isSelected = opt.id === transpositionId;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setTranspositionId(opt.id);
                      setOpenMenu(null);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors ${
                      isSelected
                        ? 'border-[#10B981] bg-[#10B981]/15'
                        : 'border-[#1E2421] bg-[#080A09] hover:border-white/25'
                    }`}
                  >
                    <div className="min-w-0">
                      <div
                        className={`text-xs font-semibold ${
                          isSelected ? 'text-[#10B981]' : 'text-white'
                        }`}
                      >
                        {opt.title}
                      </div>
                      <div className="truncate text-[10px] text-[#6B7280]">
                        {opt.instruments}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 font-mono-tabular text-[11px] font-bold ${
                        isSelected ? 'text-[#10B981]' : 'text-neutral-400'
                      }`}
                    >
                      {opt.semitones === 0
                        ? '0 st'
                        : opt.semitones > 0
                          ? `+${opt.semitones} st`
                          : `${opt.semitones} st`}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* A4 Calibration Dropdown Menu */}
        {openMenu === 'reference' && (
          <div className="absolute right-0 top-full z-50 mt-1.5 w-full max-w-[288px] rounded-2xl border border-[#10B981]/40 bg-[#101312] p-3.5 shadow-[0_16px_48px_rgba(0,0,0,0.9)]">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="font-display text-xs font-semibold text-white">
                Calibración A4
              </span>
              <button
                type="button"
                onClick={() => {
                  setReferenceA4(440);
                  setOpenMenu(null);
                }}
                disabled={referenceA4 === 440}
                className="flex min-h-[30px] items-center gap-1 rounded-full border border-[#1E2421] bg-[#080A09] px-2.5 text-[11px] font-medium text-neutral-300 hover:border-[#10B981]/50 disabled:opacity-40"
              >
                <RotateCcw className="h-3 w-3" />
                <span>440 Hz</span>
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-xl border border-[#1E2421] bg-[#080A09] p-2">
              <button
                type="button"
                aria-label="Disminuir frecuencia de referencia"
                onClick={() => setReferenceA4((v) => Math.max(MIN_REF_HZ, v - 1))}
                disabled={referenceA4 <= MIN_REF_HZ}
                className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#1E2421] bg-[#101312] text-white hover:border-[#10B981]/50 disabled:opacity-40"
              >
                <Minus className="h-4 w-4" />
              </button>

              <span className="font-mono-tabular text-lg font-bold text-[#10B981]">
                {referenceA4} Hz
              </span>

              <button
                type="button"
                aria-label="Aumentar frecuencia de referencia"
                onClick={() => setReferenceA4((v) => Math.min(MAX_REF_HZ, v + 1))}
                disabled={referenceA4 >= MAX_REF_HZ}
                className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#1E2421] bg-[#101312] text-white hover:border-[#10B981]/50 disabled:opacity-40"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-2.5">
              <input
                type="range"
                aria-label="Frecuencia de referencia A4"
                min={MIN_REF_HZ}
                max={MAX_REF_HZ}
                step={1}
                value={referenceA4}
                onChange={(e) => setReferenceA4(Number(e.target.value))}
                className="studio-slider w-full"
              />
              <div className="flex justify-between font-mono-tabular text-[10px] text-[#6B7280]">
                <span>432 Hz</span>
                <span>440 Hz</span>
                <span>445 Hz</span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Compact Central Note Readout (#080A09) */}
      <div
        className={`flex min-h-0 flex-1 flex-col items-center justify-center rounded-xl border px-3 py-4 transition-colors duration-150 ${
          isInTune
            ? 'border-[#10B981] bg-[linear-gradient(180deg,rgba(16,185,129,0.1)_0%,rgba(5,6,6,0.95)_100%)] shadow-[0_0_20px_rgba(16,185,129,0.12)]'
            : 'border-emerald-500/30 bg-[linear-gradient(180deg,rgba(16,185,129,0.06)_0%,rgba(5,6,6,0.95)_100%)]'
        }`}
      >
        <span
          className={`mb-1.5 text-[11px] font-light ${
            isInTune
              ? 'text-[#10B981]'
              : isClose
                ? 'text-white'
                : pitch
                  ? 'text-red-400'
                  : 'text-[#9CA3AF]'
          }`}
        >
          {tuningStatusText}
        </span>

        <div className="flex items-baseline justify-center gap-1">
          <span
            className={`font-editorial text-[5rem] leading-none tracking-tight sm:text-[6rem] ${
              !displayedNote
                ? 'text-neutral-600'
                : isInTune
                  ? 'text-[#10B981] drop-shadow-[0_0_18px_rgba(16,185,129,0.35)]'
                  : 'text-white drop-shadow-[0_0_18px_rgba(16,185,129,0.25)]'
            }`}
          >
            {displayedNote ? displayedNote.noteName : '--'}
          </span>
          {displayedNote && (
            <span
              className={`font-editorial text-3xl sm:text-4xl ${
                isInTune ? 'text-[#10B981]' : 'text-neutral-300'
              }`}
            >
              {displayedNote.octave}
            </span>
          )}
        </div>

        {/* Frequency (Hz), Concert Pitch Reference & Cents Deviation on Same Line */}
        <div className="mt-2 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-0.5 text-sm text-neutral-300 sm:text-base">
          <span className="font-editorial text-lg sm:text-xl">
            {pitch ? `${pitch.frequency.toFixed(1)} Hz` : '---.- Hz'}
          </span>
          {isTransposed && (
            <>
              <span aria-hidden="true" className="text-[#6B7280]">
                ·
              </span>
              <span className="font-sans text-xs font-light text-neutral-400">
                Real: {concertNote ? `${concertNote.noteName}${concertNote.octave}` : '--'}
              </span>
            </>
          )}
          <span aria-hidden="true" className="text-[#6B7280]">
            ·
          </span>
          <span
            className={`font-editorial text-lg sm:text-xl ${
              !pitch
                ? 'text-[#6B7280]'
                : isInTune
                  ? 'text-[#10B981]'
                  : isClose
                    ? 'text-white'
                    : 'text-red-400'
            }`}
          >
            {pitch
              ? `${pitch.cents >= 0 ? '+' : ''}${pitch.cents.toFixed(1)} cents`
              : '0.0 cents'}
          </span>
        </div>

        {/* Horizontal Cents Deviation Bar (-50¢ to +50¢) */}
        <div className="mt-3.5 w-full max-w-md">
          <div className="relative h-8 w-full rounded-lg border border-[#1E2421] bg-[#050606] px-2">
            <div
              aria-hidden="true"
              className={`absolute top-1 bottom-1 left-1/2 -translate-x-1/2 rounded transition-colors ${
                isInTune ? 'bg-[#10B981]/35' : 'bg-[#10B981]/15'
              }`}
              style={{ width: '6%' }}
            />

            <div
              aria-hidden="true"
              className="absolute top-0 bottom-0 left-1/2 w-px -translate-x-1/2 bg-white/40"
            />

            {pitch && (
              <div
                className={`absolute top-1 bottom-1 w-2 -translate-x-1/2 rounded-sm transition-[left,background-color] duration-75 ${
                  isInTune
                    ? 'bg-[#10B981] shadow-[0_0_12px_#10B981]'
                    : isClose
                      ? 'bg-white'
                      : 'bg-red-400'
                }`}
                style={{ left: `${needlePercent}%` }}
              />
            )}
          </div>

          <div className="mt-1 flex justify-between font-mono-tabular text-[10px] text-[#6B7280]">
            <span>-50¢</span>
            <span>-25¢</span>
            <span className={isInTune ? 'font-bold text-[#10B981]' : 'text-white'}>
              0¢
            </span>
            <span>+25¢</span>
            <span>+50¢</span>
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

      {/* Slim Stylized Action Button (~42px) */}
      <button
        type="button"
        onClick={handleToggleTuner}
        className={`flex h-[42px] shrink-0 w-full items-center justify-center gap-2 rounded-xl border px-4 text-sm font-medium transition-all active:scale-[0.99] whitespace-nowrap ${
          isActive
            ? 'border-red-500/50 bg-[#080A09] text-red-300 hover:bg-red-950/30'
            : 'border-[#10B981] bg-[#10B981] text-[#050606] hover:bg-[#34D399]'
        }`}
      >
        {isActive ? (
          <>
            <MicOff className="h-4 w-4 shrink-0" />
            <span>Detener</span>
          </>
        ) : (
          <>
            <Mic className="h-4 w-4 shrink-0 text-[#050606]" />
            <span>Activar Afinador</span>
          </>
        )}
      </button>
    </section>
  );
};
