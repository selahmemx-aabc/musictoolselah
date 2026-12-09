import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ChevronDown,
  Minus,
  Music,
  Play,
  Plus,
  RotateCcw,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import { audioEngine } from '../audio/audioEngine';

const MIN_BPM = 30;
const MAX_BPM = 260;
const MAX_EIGHTHS = 16;

type PresetId =
  | '2/4'
  | '3/4'
  | '4/4'
  | '5/4'
  | '6/8'
  | '5/8'
  | '7/8'
  | '9/8'
  | '11/8'
  | 'custom';

type SubdivisionKey = 'quarter' | 'eighth' | 'triplet' | 'sixteenth';

interface TimePreset {
  id: Exclude<PresetId, 'custom'>;
  label: string;
  kind: 'simple' | 'amalgam';
  beats?: number;
  groups?: number[];
}

const TIME_PRESETS: TimePreset[] = [
  { id: '2/4', label: '2/4', kind: 'simple', beats: 2 },
  { id: '3/4', label: '3/4', kind: 'simple', beats: 3 },
  { id: '4/4', label: '4/4', kind: 'simple', beats: 4 },
  { id: '5/4', label: '5/4', kind: 'simple', beats: 5 },
  { id: '6/8', label: '6/8', kind: 'amalgam', groups: [3, 3] },
  { id: '5/8', label: '5/8', kind: 'amalgam', groups: [2, 3] },
  { id: '7/8', label: '7/8', kind: 'amalgam', groups: [2, 2, 3] },
  { id: '9/8', label: '9/8', kind: 'amalgam', groups: [2, 2, 2, 3] },
  { id: '11/8', label: '11/8', kind: 'amalgam', groups: [3, 3, 3, 2] },
];

const SUBDIVISIONS: { id: SubdivisionKey; label: string; factor: number; symbol: string }[] = [
  { id: 'quarter', label: 'Negra', factor: 1, symbol: '1/4' },
  { id: 'eighth', label: 'Corcheas', factor: 2, symbol: '1/8' },
  { id: 'triplet', label: 'Tresillos', factor: 3, symbol: '1/8T' },
  { id: 'sixteenth', label: 'Semicorcheas', factor: 4, symbol: '1/16' },
];

const LOOKAHEAD_MS = 25;
const SCHEDULE_AHEAD_SEC = 0.1;

type ClickRole = 'bar-accent' | 'group-accent' | 'main-beat' | 'subdivision';

interface ScheduledVisualEvent {
  stepIndex: number;
  subIndex: number;
  time: number;
}

interface MetronomeModuleProps {
  bpm: number;
  onBpmChange: (nextBpm: number) => void;
  onStatusChange?: (status: string) => void;
}

function clampBpm(val: number): number {
  return Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(val)));
}

export const MetronomeModule: React.FC<MetronomeModuleProps> = ({
  bpm,
  onBpmChange,
  onStatusChange,
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState<PresetId>('4/4');
  const [amalgamGroups, setAmalgamGroups] = useState<number[]>([2, 2, 3]);
  const [accentEnabled, setAccentEnabled] = useState(true);
  const [subdivision, setSubdivision] = useState<SubdivisionKey>('quarter');
  const [activeStep, setActiveStep] = useState<number | null>(null);
  const [activeSub, setActiveSub] = useState<number>(0);

  // Floating dropdown state ('meter' | 'subdivision' | null)
  const [openMenu, setOpenMenu] = useState<'meter' | 'subdivision' | null>(null);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  const activePresetObj = TIME_PRESETS.find((p) => p.id === selectedPreset);
  const isAmalgamMode = selectedPreset === 'custom' || activePresetObj?.kind === 'amalgam';

  const simpleBeatsPerBar = activePresetObj?.beats ?? 4;
  const subFactor = SUBDIVISIONS.find((s) => s.id === subdivision)?.factor ?? 1;

  const totalEighths = useMemo(
    () => amalgamGroups.reduce((acc, g) => acc + g, 0),
    [amalgamGroups]
  );

  const amalgamPulseRoles = useMemo(() => {
    const roles: { role: 'bar' | 'group' | 'inner'; groupIdx: number; posInGroup: number }[] = [];
    amalgamGroups.forEach((groupSize, groupIdx) => {
      for (let p = 0; p < groupSize; p++) {
        if (groupIdx === 0 && p === 0) {
          roles.push({ role: 'bar', groupIdx, posInGroup: p });
        } else if (p === 0) {
          roles.push({ role: 'group', groupIdx, posInGroup: p });
        } else {
          roles.push({ role: 'inner', groupIdx, posInGroup: p });
        }
      }
    });
    return roles;
  }, [amalgamGroups]);

  const activeMeterShort = isAmalgamMode ? `${totalEighths}/8` : selectedPreset;
  const activeSubLabel = isAmalgamMode
    ? 'Octavos'
    : SUBDIVISIONS.find((s) => s.id === subdivision)?.label ?? 'Negra';

  // Refs for real-time zero-jitter access inside lookahead scheduler
  const bpmRef = useRef(bpm);
  bpmRef.current = bpm;

  const isAmalgamModeRef = useRef(isAmalgamMode);
  isAmalgamModeRef.current = isAmalgamMode;

  const simpleBeatsRef = useRef(simpleBeatsPerBar);
  simpleBeatsRef.current = simpleBeatsPerBar;

  const amalgamRolesRef = useRef(amalgamPulseRoles);
  amalgamRolesRef.current = amalgamPulseRoles;

  const accentEnabledRef = useRef(accentEnabled);
  accentEnabledRef.current = accentEnabled;

  const subFactorRef = useRef(subFactor);
  subFactorRef.current = subFactor;

  const schedulerTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const nextNoteTimeRef = useRef<number>(0);
  const currentStepRef = useRef<number>(0);
  const currentSubRef = useRef<number>(0);
  const visualQueueRef = useRef<ScheduledVisualEvent[]>([]);
  const tapTimesRef = useRef<number[]>([]);

  // Close floating dropdown when tapping outside
  useEffect(() => {
    if (!openMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(e.target as Node)
      ) {
        setOpenMenu(null);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [openMenu]);

  const scheduleClick = useCallback(
    (ctx: AudioContext, time: number, role: ClickRole, stepIndex: number, subIndex: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      if (role === 'bar-accent') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(1200, time);
        gain.gain.setValueAtTime(0.0001, time);
        gain.gain.linearRampToValueAtTime(0.85, time + 0.002);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.048);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(time);
        osc.stop(time + 0.055);
      } else if (role === 'group-accent') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(950, time);
        gain.gain.setValueAtTime(0.0001, time);
        gain.gain.linearRampToValueAtTime(0.62, time + 0.002);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.04);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(time);
        osc.stop(time + 0.046);
      } else if (role === 'main-beat') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(800, time);
        gain.gain.setValueAtTime(0.0001, time);
        gain.gain.linearRampToValueAtTime(0.55, time + 0.002);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.04);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(time);
        osc.stop(time + 0.045);
      } else {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(650, time);
        gain.gain.setValueAtTime(0.0001, time);
        gain.gain.linearRampToValueAtTime(0.24, time + 0.002);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.028);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(time);
        osc.stop(time + 0.032);
      }

      osc.onended = () => {
        try {
          osc.disconnect();
          gain.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      };

      visualQueueRef.current.push({ stepIndex, subIndex, time });
    },
    []
  );

  const stopMetronome = useCallback(() => {
    if (schedulerTimerRef.current !== null) {
      window.clearInterval(schedulerTimerRef.current);
      schedulerTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    visualQueueRef.current = [];
    currentStepRef.current = 0;
    currentSubRef.current = 0;
    setIsPlaying(false);
    setActiveStep(null);
    setActiveSub(0);
    onStatusChange?.('En espera');
  }, [onStatusChange]);

  useEffect(() => {
    const unregister = audioEngine.registerCleanup(stopMetronome);
    return () => {
      unregister();
      stopMetronome();
    };
  }, [stopMetronome]);

  useEffect(() => {
    const maxSteps = isAmalgamMode ? Math.max(1, totalEighths) : simpleBeatsPerBar;
    if (currentStepRef.current >= maxSteps) {
      currentStepRef.current = 0;
    }
    currentSubRef.current = 0;
  }, [isAmalgamMode, totalEighths, simpleBeatsPerBar]);

  const startMetronome = async () => {
    const ctx = await audioEngine.ensureContext();
    stopMetronome();

    currentStepRef.current = 0;
    currentSubRef.current = 0;
    nextNoteTimeRef.current = ctx.currentTime + 0.04;
    setIsPlaying(true);
    onStatusChange?.('Activo');

    const runScheduler = () => {
      if (nextNoteTimeRef.current < ctx.currentTime - 0.15) {
        nextNoteTimeRef.current = ctx.currentTime + 0.02;
      }

      while (nextNoteTimeRef.current < ctx.currentTime + SCHEDULE_AHEAD_SEC) {
        const secondsPerQuarter = 60.0 / bpmRef.current;

        if (isAmalgamModeRef.current) {
          const roles = amalgamRolesRef.current;
          const total = Math.max(1, roles.length);
          const idx = currentStepRef.current % total;
          const info = roles[idx];

          let role: ClickRole = 'subdivision';
          if (info?.role === 'bar') {
            role = accentEnabledRef.current ? 'bar-accent' : 'group-accent';
          } else if (info?.role === 'group') {
            role = 'group-accent';
          } else {
            role = 'subdivision';
          }

          scheduleClick(ctx, nextNoteTimeRef.current, role, idx, 0);

          nextNoteTimeRef.current += secondsPerQuarter / 2;
          currentStepRef.current = (idx + 1) % total;
        } else {
          const beat = currentStepRef.current % simpleBeatsRef.current;
          const sub = currentSubRef.current;

          let role: ClickRole = 'subdivision';
          if (sub === 0) {
            role = beat === 0 && accentEnabledRef.current ? 'bar-accent' : 'main-beat';
          }

          scheduleClick(ctx, nextNoteTimeRef.current, role, beat, sub);

          const stepDuration = secondsPerQuarter / subFactorRef.current;
          nextNoteTimeRef.current += stepDuration;

          currentSubRef.current += 1;
          if (currentSubRef.current >= subFactorRef.current) {
            currentSubRef.current = 0;
            currentStepRef.current = (beat + 1) % simpleBeatsRef.current;
          }
        }
      }
    };

    runScheduler();
    schedulerTimerRef.current = window.setInterval(runScheduler, LOOKAHEAD_MS);

    const drawVisuals = () => {
      const currentTime = ctx.currentTime;
      const queue = visualQueueRef.current;

      while (queue.length > 0 && queue[0].time <= currentTime + 0.008) {
        const event = queue.shift()!;
        setActiveStep(event.stepIndex);
        setActiveSub(event.subIndex);
      }

      rafRef.current = requestAnimationFrame(drawVisuals);
    };

    rafRef.current = requestAnimationFrame(drawVisuals);
  };

  const handleTogglePlay = () => {
    if (isPlaying) {
      stopMetronome();
    } else {
      void startMetronome();
    }
  };

  const handleSelectPreset = (preset: TimePreset) => {
    setSelectedPreset(preset.id);
    if (preset.kind === 'amalgam' && preset.groups) {
      setAmalgamGroups([...preset.groups]);
    }
    setOpenMenu(null);
  };

  const handleAddGroup = (size: 2 | 3) => {
    if (totalEighths + size > MAX_EIGHTHS) return;
    setSelectedPreset('custom');
    setAmalgamGroups((prev) => [...prev, size]);
  };

  const handleRemoveGroup = (indexToRemove: number) => {
    if (amalgamGroups.length <= 1) return;
    setSelectedPreset('custom');
    setAmalgamGroups((prev) => prev.filter((_, idx) => idx !== indexToRemove));
  };

  const handleReverseGroups = () => {
    setSelectedPreset('custom');
    setAmalgamGroups((prev) => [...prev].reverse());
  };

  const handleResetGroups = () => {
    setSelectedPreset('custom');
    setAmalgamGroups([2, 3]);
  };

  const handleTapTempo = () => {
    const now = performance.now();
    const taps = tapTimesRef.current;

    if (taps.length > 0 && now - taps[taps.length - 1] > 2200) {
      tapTimesRef.current = [now];
      return;
    }

    taps.push(now);
    if (taps.length > 9) {
      taps.shift();
    }

    if (taps.length >= 2) {
      const intervals: number[] = [];
      for (let i = 1; i < taps.length; i++) {
        intervals.push(taps[i] - taps[i - 1]);
      }
      const avgMs = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      onBpmChange(clampBpm(60000 / avgMs));
    }
  };

  const groupedLedBlocks = useMemo(() => {
    let runningIdx = 0;
    return amalgamGroups.map((size, groupIdx) => {
      const indices: number[] = [];
      for (let i = 0; i < size; i++) {
        indices.push(runningIdx++);
      }
      return { groupIdx, size, indices };
    });
  }, [amalgamGroups]);

  return (
    <section className="flex min-h-0 flex-1 flex-col justify-between gap-2 rounded-2xl border border-[#1E2421] bg-[#101312] p-3 sm:gap-3 sm:p-4">
        {/* Compact Header + Grouped Visual Beat LEDs */}
        <div className="flex shrink-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-editorial text-xl tracking-wide text-white sm:text-2xl">
              Metrónomo
            </h2>
            <span className="font-mono-tabular text-[11px] font-light text-[#9CA3AF]">
              {isAmalgamMode ? `${totalEighths}/8 (${amalgamGroups.join('+')})` : selectedPreset}
              {' · '}
              {accentEnabled ? 'Acento T1' : 'Sin acento'}
            </span>
          </div>

          <div
            aria-label="Indicador visual de tiempos"
            className="flex min-h-[38px] flex-wrap items-center justify-center gap-2 rounded-xl border border-[#1E2421] bg-[#080A09] px-3 py-1.5"
          >
            {isAmalgamMode ? (
              groupedLedBlocks.map((block) => (
                <div
                  key={block.groupIdx}
                  className="flex items-center gap-1.5 rounded-full border border-[#1E2421]/80 bg-[#050606] px-2 py-1"
                >
                  {block.indices.map((pulseIdx, posInGroup) => {
                    const isCurrent = isPlaying && activeStep === pulseIdx;
                    const isBarDownbeat = pulseIdx === 0;
                    const isGroupStart = posInGroup === 0 && !isBarDownbeat;

                    let ledStyle = 'border-[#1E2421] bg-[#101312]';
                    if (isCurrent) {
                      if (isBarDownbeat && accentEnabled) {
                        ledStyle =
                          'scale-125 border-[#10B981] bg-[#10B981] shadow-[0_0_14px_#10B981]';
                      } else if (isBarDownbeat || isGroupStart) {
                        ledStyle =
                          'scale-115 border-white bg-white shadow-[0_0_10px_rgba(255,255,255,0.75)]';
                      } else {
                        ledStyle = 'scale-105 border-neutral-400 bg-neutral-400';
                      }
                    } else if (isBarDownbeat && accentEnabled) {
                      ledStyle = 'border-[#10B981]/50 bg-[#10B981]/15';
                    } else if (isGroupStart) {
                      ledStyle = 'border-white/30 bg-white/10';
                    }

                    return (
                      <span
                        key={pulseIdx}
                        aria-hidden="true"
                        className={`h-3 w-3 rounded-full border transition-all duration-75 ${ledStyle}`}
                      />
                    );
                  })}
                </div>
              ))
            ) : (
              <div className="flex items-center gap-3 py-0.5">
                {Array.from({ length: simpleBeatsPerBar }).map((_, idx) => {
                  const isCurrent = isPlaying && activeStep === idx;
                  const isBeatOne = idx === 0;
                  const isMainPulse = isCurrent && activeSub === 0;

                  let ledStyle = 'border-[#1E2421] bg-[#050606]';
                  if (isCurrent) {
                    if (isBeatOne && accentEnabled) {
                      ledStyle = isMainPulse
                        ? 'scale-125 border-[#10B981] bg-[#10B981] shadow-[0_0_14px_#10B981]'
                        : 'border-[#10B981]/70 bg-[#10B981]/60';
                    } else {
                      ledStyle = isMainPulse
                        ? 'scale-115 border-white bg-white shadow-[0_0_10px_rgba(255,255,255,0.65)]'
                        : 'border-[#10B981]/60 bg-[#10B981]/40';
                    }
                  } else if (isBeatOne && accentEnabled) {
                    ledStyle = 'border-[#10B981]/45 bg-[#10B981]/10';
                  }

                  return (
                    <span
                      key={idx}
                      aria-hidden="true"
                      className={`h-3.5 w-3.5 rounded-full border transition-all duration-75 ${ledStyle}`}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Studio Premium BPM Screen with - / + and Smooth Tempo Slider */}
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center rounded-xl border border-emerald-500/30 bg-[linear-gradient(180deg,rgba(16,185,129,0.08)_0%,rgba(5,6,6,0.95)_100%)] px-4 py-3">
          <div className="flex w-full items-center justify-between gap-3">
            <button
              type="button"
              aria-label="Disminuir 1 BPM"
              onClick={() => onBpmChange(clampBpm(bpm - 1))}
              disabled={bpm <= MIN_BPM}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#1E2421] bg-[#101312] text-white transition-colors hover:border-[#10B981]/60 hover:text-[#10B981] active:scale-95 disabled:opacity-40"
            >
              <Minus className="h-4 w-4" />
            </button>

            <div className="text-center">
              <div className="font-editorial text-[4.5rem] leading-none tracking-tight text-white drop-shadow-[0_0_18px_rgba(16,185,129,0.35)] sm:text-[5.25rem]">
                {bpm}
              </div>
              <div className="mt-1 text-[11px] font-light text-[#9CA3AF]">
                BPM
              </div>
            </div>

            <button
              type="button"
              aria-label="Aumentar 1 BPM"
              onClick={() => onBpmChange(clampBpm(bpm + 1))}
              disabled={bpm >= MAX_BPM}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#1E2421] bg-[#101312] text-white transition-colors hover:border-[#10B981]/60 hover:text-[#10B981] active:scale-95 disabled:opacity-40"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-2.5 w-full">
            <input
              type="range"
              aria-label="Ajuste de tempo en BPM"
              min={MIN_BPM}
              max={MAX_BPM}
              step={1}
              value={bpm}
              onChange={(e) => onBpmChange(Number(e.target.value))}
              className="studio-slider w-full"
            />
            <div
              aria-hidden="true"
              className="-mt-0.5 mb-0.5 flex items-center justify-between px-2"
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
            <div className="flex justify-between font-mono-tabular text-[10px] text-[#6B7280]">
              <span>30</span>
              <span>120</span>
              <span>260</span>
            </div>
          </div>
        </div>

        {/* Single-Row Dropdown Selectors (Compás 50% | Subdivisión 50%) */}
        <div ref={menuContainerRef} className="relative shrink-0">
          <div className="grid grid-cols-2 gap-2.5">
            {/* Left Selector: Compás */}
            <button
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'meter' ? null : 'meter'))}
              aria-expanded={openMenu === 'meter'}
              className={`flex h-[38px] w-full items-center justify-between gap-1.5 rounded-full border px-3.5 text-xs font-normal transition-colors ${
                openMenu === 'meter'
                  ? 'border-[#10B981] bg-[#10B981]/15 text-[#10B981]'
                  : 'border-[#1E2421] bg-[#080A09] text-white hover:border-[#10B981]/50'
              }`}
            >
              <span className="truncate">
                Compás: <span className="font-mono-tabular text-[#10B981]">{activeMeterShort}</span>
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                  openMenu === 'meter' ? 'rotate-180 text-[#10B981]' : 'text-[#6B7280]'
                }`}
              />
            </button>

            {/* Right Selector: Subdivisión */}
            <button
              type="button"
              onClick={() =>
                setOpenMenu((m) => (m === 'subdivision' ? null : 'subdivision'))
              }
              aria-expanded={openMenu === 'subdivision'}
              className={`flex h-[38px] w-full items-center justify-between gap-1.5 rounded-full border px-3.5 text-xs font-normal transition-colors ${
                openMenu === 'subdivision'
                  ? 'border-[#10B981] bg-[#10B981]/15 text-[#10B981]'
                  : 'border-[#1E2421] bg-[#080A09] text-white hover:border-[#10B981]/50'
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                <Music className="h-3.5 w-3.5 shrink-0 text-[#10B981]" />
                <span className="truncate">{activeSubLabel}</span>
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                  openMenu === 'subdivision' ? 'rotate-180 text-[#10B981]' : 'text-[#6B7280]'
                }`}
              />
            </button>
          </div>

          {/* Floating Popover: Compás + Acento + Constructor de Amalgama */}
          {openMenu === 'meter' && (
            <div className="absolute bottom-full left-0 right-0 z-50 mb-2 max-h-[65dvh] overflow-y-auto rounded-2xl border border-[#10B981]/40 bg-[#101312] p-4 shadow-[0_16px_48px_rgba(0,0,0,0.9)]">
              <div className="mb-3 flex items-center justify-between gap-2">
                <span className="font-display text-sm font-semibold text-white">
                  Compás y Amalgama
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAccentEnabled((v) => !v)}
                    aria-pressed={accentEnabled}
                    className={`flex min-h-[34px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      accentEnabled
                        ? 'border-[#10B981]/60 bg-[#10B981]/15 text-[#10B981]'
                        : 'border-[#1E2421] bg-[#080A09] text-[#6B7280]'
                    }`}
                  >
                    <Volume2 className="h-3 w-3" />
                    <span>Acento T1: {accentEnabled ? 'Sí' : 'No'}</span>
                  </button>
                  <button
                    type="button"
                    aria-label="Cerrar menú de compás"
                    onClick={() => setOpenMenu(null)}
                    className="flex h-[34px] w-[34px] items-center justify-center rounded-full border border-[#1E2421] bg-[#080A09] text-[#6B7280] hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Quick Presets Grid */}
              <div className="grid grid-cols-3 gap-2">
                {TIME_PRESETS.map((preset) => {
                  const isSelected = selectedPreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleSelectPreset(preset)}
                      className={`flex min-h-[44px] flex-col items-center justify-center rounded-xl border font-mono-tabular transition-colors ${
                        isSelected
                          ? 'border-[#10B981] bg-[#10B981] text-[#050606]'
                          : 'border-[#1E2421] bg-[#080A09] text-neutral-200 hover:border-white/30'
                      }`}
                    >
                      <span className="text-xs font-bold leading-tight">{preset.label}</span>
                      {preset.groups && (
                        <span
                          className={`text-[9px] leading-tight ${
                            isSelected ? 'text-[#050606]/80 font-semibold' : 'text-[#6B7280]'
                          }`}
                        >
                          {preset.groups.join('+')}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Amalgam Binary/Ternary Constructor */}
              <div className="mt-3 rounded-xl border border-[#1E2421] bg-[#080A09] p-3">
                <div className="mb-2 flex items-center justify-between text-xs">
                  <span className="font-semibold text-white">Constructor (+2 / +3)</span>
                  <span className="font-mono-tabular font-bold text-[#10B981]">
                    {totalEighths}/8 ({totalEighths}/{MAX_EIGHTHS})
                  </span>
                </div>

                {/* Formula Capsules */}
                <div className="mb-2.5 flex flex-wrap items-center gap-1.5 rounded-lg border border-[#1E2421] bg-[#050606] p-2">
                  {amalgamGroups.map((size, idx) => (
                    <React.Fragment key={`${idx}-${size}`}>
                      {idx > 0 && (
                        <span className="font-mono-tabular text-xs font-bold text-[#6B7280]">
                          +
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveGroup(idx)}
                        disabled={amalgamGroups.length <= 1}
                        className="inline-flex min-h-[30px] items-center gap-1 rounded-full border border-[#10B981]/50 bg-[#101312] px-2.5 py-0.5 font-mono-tabular text-xs font-bold text-white hover:border-red-400/70 hover:text-red-300 disabled:cursor-default"
                      >
                        <span>{size}</span>
                        {amalgamGroups.length > 1 && <X className="h-3 w-3 text-[#6B7280]" />}
                      </button>
                    </React.Fragment>
                  ))}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={totalEighths + 2 > MAX_EIGHTHS}
                    onClick={() => handleAddGroup(2)}
                    className="flex min-h-[40px] items-center justify-center rounded-lg border border-[#1E2421] bg-[#101312] text-xs font-bold text-white hover:border-[#10B981] hover:text-[#10B981] disabled:opacity-40"
                  >
                    +2 (Binario)
                  </button>
                  <button
                    type="button"
                    disabled={totalEighths + 3 > MAX_EIGHTHS}
                    onClick={() => handleAddGroup(3)}
                    className="flex min-h-[40px] items-center justify-center rounded-lg border border-[#1E2421] bg-[#101312] text-xs font-bold text-white hover:border-[#10B981] hover:text-[#10B981] disabled:opacity-40"
                  >
                    +3 (Ternario)
                  </button>
                </div>

                <div className="mt-2 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={amalgamGroups.length < 2}
                    onClick={handleReverseGroups}
                    className="flex min-h-[36px] items-center justify-center gap-1 rounded-lg border border-[#1E2421] bg-[#101312] text-[11px] font-medium text-neutral-300 hover:border-white/30 disabled:opacity-40"
                  >
                    <ArrowLeftRight className="h-3 w-3" />
                    <span>Invertir</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleResetGroups}
                    className="flex min-h-[36px] items-center justify-center gap-1 rounded-lg border border-[#1E2421] bg-[#101312] text-[11px] font-medium text-neutral-300 hover:border-white/30"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>Reiniciar</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Floating Popover: Subdivisión */}
          {openMenu === 'subdivision' && (
            <div className="absolute bottom-full right-0 z-50 mb-2 w-full rounded-2xl border border-[#10B981]/40 bg-[#101312] p-3.5 shadow-[0_16px_48px_rgba(0,0,0,0.9)] sm:w-72">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-display text-sm font-semibold text-white">
                  Subdivisión rítmica
                </span>
                {isAmalgamMode && (
                  <span className="text-[10px] font-medium text-[#10B981]">
                    Compás en octavos
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                {SUBDIVISIONS.map((sub) => {
                  const isSelected = !isAmalgamMode && subdivision === sub.id;
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => {
                        if (isAmalgamMode) {
                          setSelectedPreset('4/4');
                        }
                        setSubdivision(sub.id);
                        setOpenMenu(null);
                      }}
                      className={`flex min-h-[48px] flex-col items-center justify-center rounded-xl border px-3 py-1.5 transition-colors ${
                        isSelected
                          ? 'border-[#10B981] bg-[#10B981]/15 text-[#10B981]'
                          : 'border-[#1E2421] bg-[#080A09] text-neutral-200 hover:border-white/30'
                      }`}
                    >
                      <span className="text-xs font-semibold">{sub.label}</span>
                      <span className="font-mono-tabular text-[10px] opacity-75">
                        {sub.symbol}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Compact Single-Row Action Buttons: 60% Iniciar/Detener | 40% TAP */}
        <div className="flex shrink-0 items-center gap-2.5">
          <button
            type="button"
            onClick={handleTogglePlay}
            className={`flex h-[42px] w-[60%] items-center justify-center gap-2 rounded-xl border px-4 text-sm font-medium transition-all active:scale-[0.98] whitespace-nowrap ${
              isPlaying
                ? 'border-red-500/50 bg-[#080A09] text-red-300 hover:bg-red-950/30'
                : 'border-[#10B981] bg-[#10B981] text-[#050606] hover:bg-[#34D399]'
            }`}
          >
            {isPlaying ? (
              <>
                <Square className="h-3.5 w-3.5 shrink-0 fill-current" />
                <span>Detener</span>
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5 shrink-0 fill-current text-[#050606]" />
                <span>Iniciar</span>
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
