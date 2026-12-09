import React, { useEffect, useState } from 'react';
import { Activity, AudioWaveform } from 'lucide-react';
import { audioEngine } from './audio/audioEngine';
import { BpmDelayModule } from './components/BpmDelayModule';
import { MetronomeModule } from './components/MetronomeModule';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { TunerModule } from './components/TunerModule';

type StudioTab = 'bpm' | 'tuner' | 'metronome';

const MetronomeIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M5 20h14l-3.2-14.5a2 2 0 0 0-2-1.5h-3.6a2 2 0 0 0-2 1.5L5 20Z" />
    <path d="m12 16 4-8" />
    <circle cx="12" cy="16" r="1.2" fill="currentColor" />
  </svg>
);

const TABS: { id: StudioTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'bpm', label: 'Detector BPM', icon: Activity },
  { id: 'metronome', label: 'Metrónomo', icon: MetronomeIcon },
  { id: 'tuner', label: 'Afinador', icon: AudioWaveform },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<StudioTab>('bpm');
  const [statusText, setStatusText] = useState<string>('En espera');
  const [metronomeBpm, setMetronomeBpm] = useState<number>(120);

  const handleSelectTab = (nextTab: StudioTab) => {
    if (nextTab === activeTab) return;
    audioEngine.stopAllActiveAudio();
    setStatusText('En espera');
    setActiveTab(nextTab);
  };

  const handleSendToMetronome = (detectedBpm: number) => {
    const clamped = Math.min(260, Math.max(30, Math.round(detectedBpm)));
    audioEngine.stopAllActiveAudio();
    setStatusText('En espera');
    setMetronomeBpm(clamped);
    setActiveTab('metronome');
  };

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        audioEngine.stopAllActiveAudio();
        setStatusText('En espera');
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      audioEngine.stopAllActiveAudio();
    };
  }, []);

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden bg-[#050606] text-white">
      {/* Studio Brand Header */}
      <header className="shrink-0 border-b border-[#1E2421] bg-[#050606]">
        <div className="mx-auto flex min-h-[64px] max-w-xl items-center justify-between gap-2 px-3 py-1 sm:px-4">
          <div className="flex flex-col items-start">
            <img
              src="/logo.png"
              alt="Selah"
              className="h-[52px] w-auto shrink-0 object-contain object-left sm:h-[56px]"
            />
            <h1 className="-mt-2.5 font-sans text-[9px] font-medium uppercase tracking-[0.2em] text-[#10B981] whitespace-nowrap sm:text-[10px]">
              MUSIC TOOL SELAH
            </h1>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <PWAInstallButton />
            <div className="flex items-center gap-1.5 rounded-full border border-[#1E2421] bg-[#101312] px-2.5 py-1">
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full bg-[#10B981] shadow-[0_0_8px_#10B981]"
              />
              <span className="text-[11px] font-normal text-neutral-200 whitespace-nowrap">
                {statusText}
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* Active Studio Module (fills remaining height without scroll) */}
      <main className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col px-3 py-2 sm:px-4 sm:py-3">
        {activeTab === 'bpm' && (
          <BpmDelayModule
            onStatusChange={setStatusText}
            onSendToMetronome={handleSendToMetronome}
          />
        )}
        {activeTab === 'tuner' && <TunerModule onStatusChange={setStatusText} />}
        {activeTab === 'metronome' && (
          <MetronomeModule
            bpm={metronomeBpm}
            onBpmChange={setMetronomeBpm}
            onStatusChange={setStatusText}
          />
        )}
      </main>

      <OfflineIndicator />

      {/* Native Android-Style Bottom Navigation Bar */}
      <nav
        aria-label="Módulos del estudio"
        className="shrink-0 z-40 border-t border-[#10B981]/30 bg-[#090B0A]/95 backdrop-blur-md pb-safe"
      >
        <div className="mx-auto grid h-[60px] max-w-3xl grid-cols-3 items-stretch sm:h-[64px]">
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleSelectTab(tab.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex min-h-[54px] flex-col items-center justify-center gap-1 px-2 transition-colors active:bg-[#101312] ${
                  isActive
                    ? 'text-[#10B981]'
                    : 'text-[#6B7280] hover:text-neutral-300'
                }`}
              >
                <Icon className="h-[18px] w-[18px] shrink-0" />
                <span className="text-[11px] font-medium tracking-tight whitespace-nowrap">
                  {tab.label}
                </span>
                <span
                  aria-hidden="true"
                  className={`h-1 w-1 rounded-full transition-opacity ${
                    isActive
                      ? 'bg-[#10B981] opacity-100 shadow-[0_0_6px_#10B981]'
                      : 'opacity-0'
                  }`}
                />
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
