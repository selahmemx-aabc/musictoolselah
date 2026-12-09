// Shared single AudioContext and microphone/generator lifecycle manager

class SharedAudioEngine {
  private ctx: AudioContext | null = null;
  private activeStream: MediaStream | null = null;
  private activeStopCallbacks: Set<() => void> = new Set();

  public async ensureContext(): Promise<AudioContext> {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  public getContext(): AudioContext | null {
    return this.ctx;
  }

  public async requestMicrophoneStream(): Promise<{ ctx: AudioContext; stream: MediaStream }> {
    // Stop any previous microphone stream first
    this.stopMicrophone();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Este navegador no soporta acceso al micrófono (getUserMedia).');
    }

    const ctx = await this.ensureContext();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        autoGainControl: false,
        noiseSuppression: false,
      },
    });
    this.activeStream = stream;
    return { ctx, stream };
  }

  public stopMicrophone(): void {
    if (this.activeStream) {
      this.activeStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      });
      this.activeStream = null;
    }
  }

  public registerCleanup(callback: () => void): () => void {
    this.activeStopCallbacks.add(callback);
    return () => {
      this.activeStopCallbacks.delete(callback);
    };
  }

  public stopAllActiveAudio(): void {
    // Execute all registered module cleanups (disconnect nodes, cancel rAFs, stop noise)
    this.activeStopCallbacks.forEach((cb) => {
      try {
        cb();
      } catch {
        // Ignore cleanup errors
      }
    });
    this.stopMicrophone();
  }
}

export const audioEngine = new SharedAudioEngine();
