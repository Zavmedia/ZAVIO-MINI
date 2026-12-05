import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Speech in and out, fully on this server: whisper.cpp for speech-to-text, Piper
 * for text-to-speech, ffmpeg for audio conversion. No cloud API, no AI model
 * deciding anything: the transcript goes through the same rule-based router as
 * typed text, so voice can never do more than typing can.
 */
export interface VoiceEngine {
  /** Speech-to-text is configured. */
  readonly canListen: boolean;
  /** Text-to-speech is configured. */
  readonly canSpeak: boolean;
  /** Audio (any format ffmpeg reads) → English text. */
  transcribe(audio: Buffer): Promise<string>;
  /** Text → OGG/Opus voice note. */
  speak(text: string): Promise<Buffer>;
}

export interface VoiceOptions {
  ffmpegBin: string;
  whisperBin: string;
  whisperModel?: string;
  /** Translate any language (e.g. Malayalam/English mix) to English text. */
  translate: boolean;
  /** Longest clip accepted, in seconds. */
  maxSeconds: number;
  threads: number;
  piperBin: string;
  piperModel?: string;
}

/** A user-facing voice problem (safe to show in chat). */
export class VoiceError extends Error {}

const run = (bin: string, args: string[], timeoutMs: number, input?: string) =>
  new Promise<string>((resolve, reject) => {
    const child = execFile(bin, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(bin)} failed: ${(stderr || err.message).toString().slice(-300)}`));
      else resolve(stdout.toString());
    });
    if (input !== undefined) child.stdin?.end(input);
  });

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};

/**
 * Turn a whisper transcript into text the rule-based parser reads like typing:
 * drop noise markers ("[BLANK_AUDIO]", "(music)"), "5 p.m." → "5 pm",
 * "task number four" → "task 4", and no trailing sentence punctuation.
 */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\b([ap])\.\s?m\.?(?=\s|$|[,!?])/gi, (_m, ap: string) => `${ap.toLowerCase()}m`)
    .replace(/\b(task|reminder|number)\s+(?:number\s+)?(\w+)\b/gi, (m, word: string, n: string) => {
      const v = WORD_NUMBERS[n.toLowerCase()] ?? (/^\d+$/.test(n) ? Number(n) : undefined);
      if (v === undefined) return m;
      return word.toLowerCase() === 'number' ? `#${v}` : `${word} ${v}`;
    })
    .replace(/\s+/g, ' ')
    .trim()
    // Spoken lead-ins: "Hey Zavio, …", "Okay, …", "So, …" (only when a request follows).
    .replace(/^(?:(?:hey|hi|hello|ok(?:ay)?|so|um+|uh+|please)?[\s,]*(?:zavio|zavvio|savio|xavio)\b|ok(?:ay)?|so|um+|uh+|alright)[\s,.!]+(?=\S)/i, '')
    .replace(/^[/!]+/, '') // speech never becomes a raw slash command (e.g. "/kill now")
    .replace(/[.!?]+$/, '')
    .trim();
}

/** Text that reads well aloud: no emojis, markers or ids-as-symbols, bounded length. */
export function speakableText(text: string, maxChars = 450): string {
  const plain = text
    .replace(/\p{Extended_Pictographic}|️/gu, '')
    .replace(/#(\d+)/g, 'number $1')
    .replace(/[•·]/g, ',')
    .replace(/\s*\n+\s*/g, '. ')
    .replace(/\s+/g, ' ')
    .replace(/(\.\s*){2,}/g, '. ')
    .trim();
  if (plain.length <= maxChars) return plain;
  const cut = plain.lastIndexOf('. ', maxChars);
  return `${plain.slice(0, cut > maxChars / 2 ? cut + 1 : maxChars)} … the rest is in the message.`;
}

export class LocalVoiceEngine implements VoiceEngine {
  /** One job at a time: speech models are CPU-heavy and the box is small. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: VoiceOptions) {}

  get canListen(): boolean {
    return !!this.o.whisperModel;
  }

  get canSpeak(): boolean {
    return !!this.o.piperModel;
  }

  transcribe(audio: Buffer): Promise<string> {
    if (!this.o.whisperModel) return Promise.reject(new VoiceError('Voice input is not set up on the server.'));
    return this.serial(() =>
      this.withTemp(async (dir) => {
        const src = path.join(dir, 'in.audio');
        const wav = path.join(dir, 'in.wav');
        await fs.writeFile(src, audio);
        // 16 kHz mono PCM is what whisper.cpp expects; -t caps the length we will process.
        await run(this.o.ffmpegBin, ['-nostdin', '-loglevel', 'error', '-y', '-i', src, '-t', String(this.o.maxSeconds), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], 60_000);
        const args = ['-m', this.o.whisperModel!, '-f', wav, '-l', 'auto', '-t', String(this.o.threads), '-nt', '-np'];
        if (this.o.translate) args.push('-tr');
        return cleanTranscript(await run(this.o.whisperBin, args, 180_000));
      }),
    );
  }

  speak(text: string): Promise<Buffer> {
    if (!this.o.piperModel) return Promise.reject(new VoiceError('Spoken replies are not set up on the server.'));
    return this.serial(() =>
      this.withTemp(async (dir) => {
        const wav = path.join(dir, 'out.wav');
        const ogg = path.join(dir, 'out.ogg');
        await run(this.o.piperBin, ['--model', this.o.piperModel!, '--output_file', wav], 60_000, speakableText(text));
        await run(this.o.ffmpegBin, ['-nostdin', '-loglevel', 'error', '-y', '-i', wav, '-c:a', 'libopus', '-b:a', '32k', ogg], 60_000);
        return fs.readFile(ogg);
      }),
    );
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zavio-voice-'));
    try {
      return await fn(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
