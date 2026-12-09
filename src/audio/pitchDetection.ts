export interface DetectedPitch {
  frequency: number;
  midi: number;
  noteName: string;
  octave: number;
  cents: number;
  clarity: number;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const NOTE_NAMES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

export function midiToNote(
  midi: number,
  preferFlats = false
): { noteName: string; octave: number } {
  const noteIndex = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const names = preferFlats ? NOTE_NAMES_FLAT : NOTE_NAMES;
  return {
    noteName: names[noteIndex],
    octave,
  };
}

/**
 * Real-time autocorrelation pitch detector (normalized difference + parabolic interpolation).
 * Detects fundamental frequencies between ~45 Hz (F#1) and ~1400 Hz (F6) reliably.
 */
export function detectPitchAutocorrelation(
  buffer: Float32Array<ArrayBufferLike>,
  sampleRate: number
): { frequency: number; clarity: number } | null {
  const size = buffer.length;
  let sumSquares = 0;
  let mean = 0;

  for (let i = 0; i < size; i++) {
    mean += buffer[i];
  }
  mean /= size;

  for (let i = 0; i < size; i++) {
    const val = buffer[i] - mean;
    sumSquares += val * val;
  }

  const rms = Math.sqrt(sumSquares / size);
  if (rms < 0.008) {
    return null;
  }

  const halfSize = Math.floor(size / 2);
  const minLag = Math.max(2, Math.floor(sampleRate / 1400));
  const maxLag = Math.min(halfSize - 2, Math.floor(sampleRate / 45));

  if (maxLag <= minLag) {
    return null;
  }

  // Compute squared difference function d(tau) and cumulative mean normalized d'(tau)
  const diff = new Float32Array(maxLag + 1);
  const cmnd = new Float32Array(maxLag + 1);
  cmnd[0] = 1;

  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0;
    for (let i = 0; i < halfSize; i++) {
      const a = buffer[i] - mean;
      const b = buffer[i + tau] - mean;
      const delta = a - b;
      sum += delta * delta;
    }
    diff[tau] = sum;
    runningSum += sum;
    cmnd[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1;
  }

  // Find first local minimum below threshold
  const threshold = 0.16;
  let bestTau = -1;
  for (let tau = minLag; tau <= maxLag - 1; tau++) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 <= maxLag - 1 && cmnd[tau + 1] < cmnd[tau]) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  // Fallback to global minimum if signal is noisy but periodic
  if (bestTau === -1) {
    let minVal = 1;
    for (let tau = minLag; tau <= maxLag - 1; tau++) {
      if (cmnd[tau] < minVal) {
        minVal = cmnd[tau];
        bestTau = tau;
      }
    }
    if (minVal > 0.35 || bestTau === -1) {
      return null;
    }
  }

  // Refine integer tau to the local minimum of raw squared difference d(tau)
  // to avoid cumulative-mean slope bias before parabolic interpolation
  while (bestTau > minLag && diff[bestTau - 1] < diff[bestTau]) {
    bestTau--;
  }
  while (bestTau < maxLag - 1 && diff[bestTau + 1] < diff[bestTau]) {
    bestTau++;
  }

  // Sub-sample parabolic interpolation using d[tau - 1], d[tau], d[tau + 1]
  const s0 = diff[bestTau - 1];
  const s1 = diff[bestTau];
  const s2 = diff[bestTau + 1];
  const a = 0.5 * (s0 + s2 - 2 * s1);
  const b = 0.5 * (s2 - s0);

  let betterTau = bestTau;
  if (a > 1e-12) {
    const shift = -b / (2 * a);
    if (Math.abs(shift) <= 1) {
      betterTau = bestTau + shift;
    }
  }

  const frequency = sampleRate / betterTau;
  if (!Number.isFinite(frequency) || frequency < 45 || frequency > 1400) {
    return null;
  }

  const clarity = Math.max(0, Math.min(1, 1 - cmnd[bestTau]));
  return { frequency, clarity };
}

export function frequencyToNote(
  frequency: number,
  referenceA4 = 440,
  clarity = 1
): DetectedPitch {
  // MIDI note number relative to A4 (69)
  const midiFloat = 69 + 12 * Math.log2(frequency / referenceA4);
  const nearestMidi = Math.round(midiFloat);
  const cents = (midiFloat - nearestMidi) * 100;
  const { noteName, octave } = midiToNote(nearestMidi);

  return {
    frequency,
    midi: nearestMidi,
    noteName,
    octave,
    cents,
    clarity,
  };
}
