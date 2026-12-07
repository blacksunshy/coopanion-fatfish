/**
 * The mouth of the TTS World: one line of text in, one spoken clip out.
 *
 * Synthesis goes through the vendored Edge TTS client (src/vendor/msedge-tts), whose WebSocket
 * is reused across lines; playback hands the clip to a player child — winmm MCI via PowerShell
 * on Windows, the built-in `afplay` on macOS — whose `play … wait` blocks until the clip ends,
 * so the child's exit is the end of the speech. A new line kills the child still speaking, the
 * way Coo starting a new sentence cuts the previous one short.
 *
 * `engine: 'http'` replaces only the synthesis step: the configured URL is asked for audio and
 * the bytes stage in the same temp directory, so playback, interruption and hush are unchanged.
 * `prepare`/`playPrepared` split synthesis from playback, which is what the sentence pipeline
 * uses to get the next sentence ready while this one is still speaking.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from './vendor/msedge-tts/index.ts';

const MP3 = OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3;

/** The engine settings one line is spoken with; the World resolves them from the config. */
export interface TtsEngineConfig {
  /** `edge` (the built-in service, the default) or `http` (a server of the person's own). */
  engine: 'edge' | 'http';
  /** Where the http engine POSTs; empty means it is not configured, which counts as a failure. */
  httpUrl: string;
  /** The `speed` field the http engine sends; `1` is the server's normal pace. */
  speed: number;
  /** How long one http attempt may take before it counts as failed. */
  timeoutMs: number;
  /** Fall back to Edge when the http engine fails, instead of leaving the line unspoken. */
  fallbackEdge: boolean;
}

/** What an install that never touched the new keys speaks with: exactly the old behaviour. */
export const DEFAULT_ENGINE: TtsEngineConfig = {
  engine: 'edge',
  httpUrl: '',
  speed: 1,
  timeoutMs: 20_000,
  fallbackEdge: true,
};

/** A clip shorter than this cannot be speech worth playing; a server that says less is broken. */
const MIN_AUDIO_BYTES = 1000;

/** One synthesised clip waiting to be played; the caller owns it until played or discarded. */
export interface PreparedClip {
  /** The temp file the clip was staged in. */
  clip: string;
  /**
   * The private temp directory the clip was synthesised in, when it has one. Edge synthesis writes
   * a fixed `audio.mp3`, so each clip gets its own directory: the sentence pipeline prepares the
   * next clip while this one still plays, and a shared file name would have the next synthesis
   * overwrite (and truncate) the clip already on the speaker.
   */
  dir?: string;
}

/** The shortest piece the pipeline gives its own clip; a shorter fragment rides with a neighbour. */
export const MIN_SENTENCE_CHARS = 6;

export interface SpeakOptions {
  voice: string;
  rate: string;
  volume: string;
  pitch: string;
}

/** After a failed synthesis the next attempts inside this window are skipped, so a rate limit or a dropped link does not spam the log. */
const COOLDOWN_MS = 10_000;
/** How many times one line is tried: a dropped link is worth one fresh connection before the line is skipped. */
const ATTEMPTS = 2;
/** The pause before that retry, long enough for a half-open socket to be gone. */
const RETRY_DELAY_MS = 400;
/**
 * How long one line may spend synthesising before it is dropped.
 *
 * The Edge client is a WebSocket kept open across lines. A network that stops answering without
 * closing it (a VPN that grabbed the route, a slept laptop) leaves `toFile()` pending forever, and
 * that one line used to hold the whole speech chain — and the "speaking" lamp — for the rest of the
 * session: the pet showed a spinner, said nothing, while the person's words kept going to DSH. The
 * deadline is above the http engine's own timeout plus one Edge retry, so a slow-but-working line
 * is never cut.
 */
const SYNTHESIS_DEADLINE_MS = 45_000;
/** How long one clip may play before its player is treated as stuck and stopped. */
const PLAYBACK_DEADLINE_MS = 5 * 60_000;

/**
 * Splits one bubble into sayable sentences at Chinese and English end punctuation. A plain `.` is
 * deliberately not a boundary: it is also the decimal point and the abbreviation marker, and a
 * wrong split is worse than a longer clip. A fragment shorter than `MIN_SENTENCE_CHARS` rides with
 * the piece after it, so a clip never carries two characters alone; the original space between two
 * glued English fragments is kept (`Fine; good.`, not `Fine;good.`).
 */
export function splitSentences(text: string): string[] {
  const raw = String(text ?? '').replace(/\r/g, '');
  if (!raw.trim()) return [];
  const pieces: Array<{ text: string; space: boolean }> = [];
  for (const part of raw.split(/(?<=[。！？!?；;…\n])/u)) {
    const piece = part.trim();
    if (piece) pieces.push({ text: piece, space: /^\s/.test(part) });
  }
  if (pieces.length === 0) return [];
  // Group fragments until a group is long enough to stand as its own clip: a two-character "嗯。"
  // rides with the sentence after it instead of getting a clip of its own.
  const out: string[] = [];
  let buffer = pieces[0].text;
  let bufferSpace = false;
  for (let i = 1; i < pieces.length; i++) {
    if (buffer.length >= MIN_SENTENCE_CHARS) {
      out.push(buffer);
      buffer = pieces[i].text;
      bufferSpace = pieces[i].space;
    } else {
      buffer += (pieces[i].space ? ' ' : '') + pieces[i].text;
    }
  }
  if (buffer.length < MIN_SENTENCE_CHARS && out.length > 0) {
    out[out.length - 1] += (bufferSpace ? ' ' : '') + buffer;
  } else {
    out.push(buffer);
  }
  return out.length ? out : [raw.trim()];
}

/**
 * One clip out of an http engine: POST `{ input, voice, speed }` and take the audio bytes back.
 * Node's own fetch does the request and `timeoutMs` caps the whole attempt. The reply's content
 * type — or its RIFF header, when the server is vague — names the temp file's extension, because
 * the Windows player has to open a matching MCI device.
 */
export async function synthesiseHttp(
  text: string,
  cfg: Pick<TtsEngineConfig, 'httpUrl' | 'speed' | 'timeoutMs'>,
  voice: string,
  stage: string,
): Promise<string> {
  const url = typeof cfg.httpUrl === 'string' ? cfg.httpUrl.trim() : '';
  if (!url) throw new Error('http engine is selected but httpUrl is empty');
  const timeoutMs = Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_ENGINE.timeoutMs;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: text, voice, speed: Number.isFinite(cfg.speed) ? cfg.speed : 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // fetch reports the deadline as a TimeoutError DOMException; older runtimes wrap it.
    const name = (err as Error)?.name;
    const cause = (err as { cause?: Error })?.cause;
    if (name === 'TimeoutError' || cause?.name === 'TimeoutError') {
      throw new Error(`http tts timed out after ${timeoutMs} ms`);
    }
    throw err;
  }
  if (!response.ok) throw new Error(`http tts answered HTTP ${response.status}`);
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length < MIN_AUDIO_BYTES) {
    throw new Error(`http tts returned ${audio.length} bytes, too short to be speech`);
  }
  const file = join(stage, `http-${randomUUID()}${clipExtension(response.headers.get('content-type'), audio)}`);
  await writeFile(file, audio);
  return file;
}

/** The extension a clip earns: the content type wins, then the RIFF header, then mp3 by default. */
export function clipExtension(contentType: string | null, audio: Buffer): '.wav' | '.mp3' {
  const type = contentType ?? '';
  if (/wav/i.test(type)) return '.wav';
  if (/mpeg|mp3/i.test(type)) return '.mp3';
  if (audio.length >= 4 && audio.toString('latin1', 0, 4) === 'RIFF') return '.wav';
  return '.mp3';
}

/**
 * The player child one clip is spoken with: `afplay` on macOS, winmm MCI through PowerShell on
 * Windows. An http engine may answer wav or mp3, and the MCI device has to match: `mpegvideo` on
 * a wave file plays nothing, `waveaudio` on an mp3 does the same. afplay sniffs the format itself.
 */
export function playCommand(clip: string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  if (platform === 'darwin') {
    return { command: 'afplay', args: [clip] };
  }
  const quoted = `"${clip}"`;
  const device = /\.wav$/i.test(clip) ? 'waveaudio' : 'mpegvideo';
  const script = [
    "Add-Type -Namespace WinMM -Name MCI -MemberDefinition '[DllImport(\"winmm.dll\", CharSet=CharSet.Auto)] public static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int len, System.IntPtr hwnd);'",
    `[WinMM.MCI]::mciSendString('open ${quoted} type ${device} alias tts', $null, 0, [System.IntPtr]::Zero) | Out-Null`,
    "[WinMM.MCI]::mciSendString('play tts wait', $null, 0, [System.IntPtr]::Zero) | Out-Null",
    "[WinMM.MCI]::mciSendString('close tts', $null, 0, [System.IntPtr]::Zero) | Out-Null",
  ].join('; ');
  return { command: 'powershell', args: ['-NoProfile', '-Command', script] };
}

export class Speaker {
  private tts: MsEdgeTTS | null = null;
  private metadataKey = '';
  private player: ChildProcess | null = null;
  private stage: string | null = null;
  private failedAt = 0;
  private warnedPlatform = false;

  /** The synthesis deadline; a field so a test can shorten it instead of waiting 45 s. */
  synthesisDeadlineMs: number = SYNTHESIS_DEADLINE_MS;

  /** One line spoken aloud; resolves when playback ends or is cut. `false` means synthesis failed and the line was skipped. */
  async speak(text: string, opts: SpeakOptions, log: (line: string) => void, engine: TtsEngineConfig = DEFAULT_ENGINE): Promise<boolean> {
    if (!this.canPlay(log)) return false;
    const prepared = await this.prepare(text, opts, log, engine);
    if (!prepared) return false;
    return this.playPrepared(prepared, log);
  }

  /**
   * Synthesises one line into a temp clip without playing it, so the next sentence can be prepared
   * while the current one is still speaking. `null` means the line was skipped (failure/cooldown).
   */
  async prepare(text: string, opts: SpeakOptions, log: (line: string) => void, engine: TtsEngineConfig = DEFAULT_ENGINE): Promise<PreparedClip | null> {
    if (Date.now() - this.failedAt < COOLDOWN_MS) return null;
    return this.synthesiseWithinDeadline(text, opts, log, engine);
  }

  /**
   * `synthesise` with a deadline, so a halted-but-open Edge socket cannot hold the speech chain
   * forever. Losing the race drops the socket (`release`) and returns `null`, which the World reads
   * as "this line was skipped": the lamp clears and the next line dials a fresh connection.
   */
  private async synthesiseWithinDeadline(
    text: string,
    opts: SpeakOptions,
    log: (line: string) => void,
    engine: TtsEngineConfig,
  ): Promise<PreparedClip | null> {
    const work = this.synthesise(text, opts, log, engine);
    let timer: NodeJS.Timeout | null = null;
    const deadline = new Promise<'deadline'>((done) => {
      timer = setTimeout(() => done('deadline'), this.synthesisDeadlineMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([work, deadline]);
    if (timer) clearTimeout(timer);
    if (outcome !== 'deadline') return outcome;
    log(`TTS synthesis still running after ${this.synthesisDeadlineMs} ms; dropping the line and its socket`);
    this.release();
    // The abandoned attempt may still produce a clip; it must not litter the stage directory.
    void work.then((prepared) => (prepared ? this.removeClip(prepared) : undefined)).catch(() => {});
    return null;
  }

  /** Plays a prepared clip and removes its temp file; `false` when this platform has no player. */
  async playPrepared(prepared: PreparedClip, log: (line: string) => void): Promise<boolean> {
    if (!this.canPlay(log)) {
      await this.discard(prepared);
      return false;
    }
    try {
      await this.play(prepared.clip, log);
      return true;
    } finally {
      await this.removeClip(prepared);
    }
  }

  /** Drops a clip that will never be played (a hush landed while it was being synthesised). */
  async discard(prepared: PreparedClip): Promise<void> {
    await this.removeClip(prepared);
  }

  /** Removes a prepared clip; an Edge clip takes its private staging directory with it. */
  private async removeClip(prepared: PreparedClip): Promise<void> {
    if (prepared.dir) await rm(prepared.dir, { recursive: true, force: true }).catch(() => {});
    else await rm(prepared.clip, { force: true }).catch(() => {});
  }

  /** Stops the clip in play, if any. */
  hush(): void {
    this.player?.kill();
    this.player = null;
  }

  async stop(): Promise<void> {
    this.hush();
    this.release();
    if (this.stage) {
      await rm(this.stage, { recursive: true, force: true }).catch(() => {});
      this.stage = null;
    }
  }

  /** Whether this platform has a player; the warning is said once per speaker. */
  private canPlay(log: (line: string) => void): boolean {
    if (process.platform === 'win32' || process.platform === 'darwin') return true;
    if (!this.warnedPlatform) {
      this.warnedPlatform = true;
      log(`TTS playback needs Windows or macOS; skipping on ${process.platform}`);
    }
    return false;
  }

  /** Drops the TTS client; the next line dials a fresh socket instead of reusing a broken one. */
  private release(): void {
    this.tts?.close();
    this.tts = null;
    this.metadataKey = '';
  }

  /** One clip out of one line, from whichever engine the config names. `null` means the line is skipped. */
  private async synthesise(
    text: string,
    opts: SpeakOptions,
    log: (line: string) => void,
    engine: TtsEngineConfig,
  ): Promise<PreparedClip | null> {
    if (engine.engine === 'http') {
      try {
        this.stage ??= await mkdtemp(join(tmpdir(), 'coopanion-tts-'));
        const clip = await synthesiseHttp(text, engine, opts.voice, this.stage);
        log(`TTS http engine: ${text.length} chars -> ${clip}`);
        return { clip };
      } catch (err) {
        const reason = (err as Error).message;
        if (engine.fallbackEdge === false) {
          this.failedAt = Date.now();
          log(`TTS http engine failed: ${reason} (fallbackEdge is off, line skipped)`);
          return null;
        }
        log(`TTS http engine failed: ${reason} (falling back to Edge)`);
      }
    }
    return this.synthesiseEdge(text, opts, log);
  }

  /** One mp3 out of one line; the WebSocket is kept across lines and re-inited only when the voice settings change. */
  private async synthesiseEdge(text: string, opts: SpeakOptions, log: (line: string) => void): Promise<PreparedClip | null> {
    const key = [opts.voice, opts.rate, opts.volume, opts.pitch].join('|');
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        this.tts ??= new MsEdgeTTS({ enableLogger: false });
        if (key !== this.metadataKey) {
          await this.tts.setMetadata(opts.voice, MP3);
          this.metadataKey = key;
        }
        this.stage ??= await mkdtemp(join(tmpdir(), 'coopanion-tts-'));
        // Each clip gets its own directory: `toFile` always writes `audio.mp3`, and the sentence
        // pipeline synthesises the next sentence while the current one is still being played. A
        // shared file name let that next synthesis truncate the clip already on the speaker.
        const dir = await mkdtemp(join(this.stage, 'clip-'));
        const { audioFilePath } = await this.tts.toFile(dir, text, {
          rate: opts.rate,
          volume: opts.volume,
          pitch: opts.pitch,
        });
        return { clip: audioFilePath, dir };
      } catch (err) {
        // A connection that timed out or dropped is not reused: the retry gets a new socket, so a
        // lost first connection costs one more try instead of silence until the World restarts.
        this.release();
        if (attempt === ATTEMPTS) {
          this.failedAt = Date.now();
          log(`TTS synthesis failed: ${(err as Error).message}`);
          return null;
        }
        await new Promise((done) => setTimeout(done, RETRY_DELAY_MS));
      }
    }
    return null;
  }

  /** Plays one clip; the player child's exit is the end of the speech, and killing it is the interruption. */
  private play(clip: string, log: (line: string) => void): Promise<void> {
    this.hush();
    return new Promise((resolve) => {
      const { command, args } = playCommand(clip);
      const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
      this.player = child;
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      // A player that never exits (a wedged PowerShell, a decoder waiting on a device) would keep
      // the chain — and the lamp — on the same clip for the rest of the session.
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this.player === child) this.player = null;
        resolve();
      };
      timer = setTimeout(() => {
        log(`TTS playback still running after ${PLAYBACK_DEADLINE_MS} ms; stopping it`);
        child.kill();
        finish();
      }, PLAYBACK_DEADLINE_MS);
      timer.unref?.();
      child.once('exit', finish);
      child.once('error', (err) => {
        log(`TTS playback failed: ${err.message}`);
        finish();
      });
    });
  }
}

/** The directory synthesised clips stage in; created on demand. */
export async function ensureStage(): Promise<string> {
  const dir = join(tmpdir(), 'coopanion-tts');
  await mkdir(dir, { recursive: true });
  return dir;
}
