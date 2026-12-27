/**
 * The Fatfish World: one pack that both speaks for the pet and bridges it to DeepSeek Harness.
 *
 * One scan per tick serves both halves from the same event store: the pet's own lines go to the
 * speaker (and, when `relayPet` is on, to the bridge), the person's typed and voice-transcribed
 * lines go to the DSH bridge. Each half keeps its own cursor, and both start at the newest event:
 * a restart replays nothing and hands over nothing said before it started. A line that arrives
 * while the bridge is down waits in a small queue and is handed over once the bridge comes back.
 *
 * The bridge half owns one WebSocket to the Host half (`packages/coopanion-connector-dsh`). DSH
 * notices arrive as events for the bot to judge, and the only word this World ever says on its own
 * is the receipt that a line was already handed over. The voice half has no words of its own: the
 * speech is the bubble's echo, and its only tool stops it — the one playing and the queued ones.
 */
import type { Language } from 'cortico/core/language.ts';
import type {
  EventEnvelope,
  ToolDef,
  World,
  WorldHost,
  WorldPanelDecl,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DshClient, PROTOCOL_VERSION, type HostFrame } from './client.ts';
import { speakable } from './clean.ts';
import {
  DEFAULT_URL,
  FATFISH_ID,
  RELAY_MAX,
  SEND_MAX,
  fatfishConfigGroups,
  resolveEngine,
  resolvePipeline,
  resolveSpeak,
  type FatfishConfigSection,
  type NotifyMode,
  type SentencePipelineConfig,
} from './config.ts';
import { discoverBridge } from './discover.ts';
import { fatfishText, type FatfishText } from './i18n/index.ts';
import { Speaker, splitSentences, type PreparedClip, type SpeakOptions, type TtsEngineConfig } from './speaker.ts';

/** The event type a person's line carries; the pet World owns the type, this World only reads it. */
const PERSON_EVENT = 'desktop-pet.message';
/** The voice-transcribed person's line; read the same way as a typed one. */
const SPEECH_EVENT = 'desktop-pet.speech';
/** The pet's own lines; the pet World owns the type, this World only reads them. */
const SELF_TYPE = 'desktop-pet.self';
/** The most events one scan reads; it reads the in-process event store, not the disk. */
const SCAN_LIMIT = 50;
/** The scan cadence; it reads the in-process event store, not the disk. */
const SCAN_MS = 1500;
/** The person's lines that may wait for the bridge while it is down; beyond this the oldest drops. */
const PENDING_MAX = 16;
/** Context spent before a fresh DSH session takes over (0.9 = hand over at 90% used). */
const HANDOVER_RATIO = 0.9;
/** Turns one DSH session runs before a fresh one takes over when DSH reports no occupancy. */
const HANDOVER_TURNS = 400;
/** How long after startup the bridge still queues lines for a DSH that has never shown up. */
const GRACE_MS = 30_000;
/** The quiet period after a successful sweep; a Host that stays put is not re-found on every retry. */
const DISCOVER_COOLDOWN_MS = 20_000;
/** The first gap after a sweep that found nothing; doubles up to the ceiling below. */
const DISCOVER_RETRY_MS = 3_000;
/** The longest gap between sweeps while no Host is up, so a late-starting DSH is still found. */
const DISCOVER_MAX_MS = 30_000;
/** The file in the data directory that remembers the port the Host last answered on. */
const BRIDGE_CACHE = 'fatfish-bridge.json';
/** A remembered port older than this is not worth dialling first. */
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** How long a `notify: results` reply waits for its turn-end before it is reported on its own. */
const RESULT_HOLD_MS = 5_000;
/** The fixed line a question reminder speaks; the wording is fixed, the question text is never read. */
const ASK_REMIND_LINE = '请选择';
/** When the reminder speaks, in milliseconds from the moment DSH shows the question. */
const ASK_REMIND_OFFSETS_MS = [0, 10_000, 60_000, 120_000] as const;

export interface FatfishWorldOptions {
  /** The live `worlds.fatfish` section. */
  cfg: FatfishConfigSection;
  /** The app language, read at each use. */
  language?(): Language;
  /** The name this pet gives DSH. */
  name?(): string;
  /**
   * A directory this World may keep small state in across runs. The remembered Host port lives
   * here, so a restart of the app can skip the sweep while DSH is still on the same port. Absent
   * in tests and in hosts that hand out no directory: nothing is remembered then.
   */
  stateDir?: string;
  /**
   * Look for the Host on loopback when the address we hold stops answering. On by default: DSH picks
   * its port at launch, so a configured URL outlives it. A test that has to own the exact address
   * turns it off rather than let whichever Host this machine runs shadow its own listener.
   */
  discover?: boolean;
}

/** The text one self event reads as; empty for events that say nothing speakable. */
export function lineOf(event: EventEnvelope, readOptions: boolean): string {
  const meta = (event.meta ?? {}) as Record<string, unknown>;
  if (meta.kind === 'say' && Array.isArray(meta.beats)) {
    const beats = (meta.beats as Array<Record<string, unknown>>)
      .map((b) => (typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean);
    return speakable(beats.join('。 '));
  }
  if (meta.kind === 'ask' && typeof meta.question === 'string') {
    const question = speakable(meta.question);
    if (!question) return '';
    const options = readOptions === false || !Array.isArray(meta.options)
      ? []
      : meta.options.filter((o): o is string => typeof o === 'string' && !!speakable(o));
    return options.length ? `${question}。 可选：${options.map((o) => speakable(o)).join('；')}` : question;
  }
  return '';
}

/** Whether a workspace name the model wrote is a path, rather than an id the Host resolves. */
function looksLikePath(value: string): boolean {
  return /[\\/]/.test(value) || /^[a-zA-Z]:/.test(value);
}

/** Do two workspace paths name the same directory on this platform? */
function sameWorkspacePath(a: string, b: string): boolean {
  const key = (value: string): string => {
    const trimmed = value.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  };
  return key(a) === key(b);
}

/** The environment prompt template; its `{{...}}` holes are filled from `envPromptVars()`. */
const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export class FatfishWorld implements World {
  readonly id = FATFISH_ID;
  private host: WorldHost | null = null;
  private client: DshClient | null = null;
  private connected = false;
  private session = '';
  private model = '';
  /** Where the voice half has read to; it starts at the newest event, so a restart replays nothing. */
  private voiceCursor = 0;
  /** Where the bridge half has read to; it starts at the newest event, so a restart hands over nothing old. */
  private bridgeCursor = 0;
  /** The person's lines already handed to DSH, by the cursor of the line's own event. */
  private readonly handedOver = new Set<number>();
  /** The person's lines waiting for the bridge to come back; capped at `PENDING_MAX`. */
  private readonly pending: Array<{ text: string; cursor: number }> = [];
  /** True once the bridge has actually connected in this run; queueing only makes sense then. */
  private everConnected = false;
  /** Until when a never-connected bridge still queues lines, in case DSH starts a little late. */
  private graceUntil = 0;
  private scanTimer: NodeJS.Timeout | null = null;
  private readonly speaker = new Speaker();
  /** Serialises speech: one clip at a time, the next starting as this one ends. */
  private chain: Promise<void> = Promise.resolve();
  /** Bumped by `tts_hush`; a queued line whose epoch has moved on is dropped instead of spoken. */
  private speechEpoch = 0;
  /** How many lines sit in the speech chain, waiting for their turn. */
  private queuedSpeech = 0;
  private speaking = false;
  private failed = false;
  /** The address discovery last found; it wins over the configured URL while DSH stays where it is. */
  private discoveredUrl: string | null = null;
  /** True while a sweep is in flight, so the reconnect loop cannot stack sweeps. */
  private discovering = false;
  /** Earliest moment the next sweep may start; a Host that was found waits longer than a missing one. */
  private nextSweepAt = 0;
  /** The gap that follows a sweep that found nothing; it doubles up to `DISCOVER_MAX_MS`. */
  private sweepWait = DISCOVER_RETRY_MS;
  /** Where the last good port is remembered; null when no directory was handed in. */
  private readonly cachePath: string | null;
  /** False once stop() ran, so a sweep still in flight does not revive a World that is leaving. */
  private running = false;
  /** When set, the pet refuses to follow the default owner and stays on this session. */
  private pinnedSession: string | null = null;
  /** Set once a handover for the current session has begun, so it happens once per session. */
  private handoverStarted = false;
  /** Session ids we have already handed over from; a session hands over at most once, even when the
   *  Host's auto-follow pulls us back into it after we had already created a replacement. */
  private readonly handedOverSessions = new Set<string>();
  /** True while the fresh session's first line is still owed. */
  private handoverSeedPending = false;
  /** The address the live socket actually dialled; sampled when the socket was created, so a
   *  rediscover that clears the hint cannot rewrite history. */
  private connectedUrl: string | null = null;
  /** The target handed to DshClient on its last connect() attempt. */
  private dialingUrl: string | null = null;
  /**
   * `notify: results` keeps one wake per finished turn: the turn's last reply and its tool count
   * wait here until `turn-end` arrives, then leave as a single notice.
   */
  private turnPending: { turn: number; reply: string | null; tools: number; timer: NodeJS.Timeout | null } | null = null;
  /** Timers of the pending question reminder; empty when no question is waiting. */
  private askRemindTimers: NodeJS.Timeout[] = [];
  /**
   * Prompts the Host is holding for this pet: approvals and `ask_user_question` cards it offered
   * because the person turned `answerForMe` on. Keyed by the id the Host accepts in `answer`.
   * A `request-end` (answered, expired, cancelled) drops the entry.
   */
  private readonly pendingRequests = new Map<string, Extract<HostFrame, { t: 'request' }>>();

  constructor(private readonly opts: FatfishWorldOptions) {
    this.cachePath = opts.stateDir ? join(opts.stateDir, BRIDGE_CACHE) : null;
  }

  private get t(): FatfishText {
    return fatfishText(this.opts.language?.() ?? 'zh');
  }

  /** The URL the person configured, or the shipped default when they left it empty. */
  private get configuredUrl(): string {
    const url = this.opts.cfg.url;
    return typeof url === 'string' && url.trim() ? url.trim() : DEFAULT_URL;
  }

  /** The address to dial: whatever discovery last found, else the configured one. */
  private get url(): string {
    return this.discoveredUrl ?? this.configuredUrl;
  }

  /** Discovery runs unless switched off in the config or by the embedding app. */
  private get discoverOn(): boolean {
    return this.opts.discover !== false && this.opts.cfg.discover !== false;
  }

  /** The configured URL with only its port replaced; host, path and query stay as the person set them. */
  private urlAtPort(port: number): string {
    try {
      const next = new URL(this.configuredUrl);
      next.port = String(port);
      return next.toString();
    } catch {
      return `ws://127.0.0.1:${port}/coopanion/pet`;
    }
  }

  /**
   * Looks for the Host on loopback when the address we hold stops answering, and once at startup.
   *
   * DSH picks its web port at launch, so a configured URL outlives the port it names. A sweep that
   * finds nothing waits a little and comes back with a longer gap, so a DSH that is still booting
   * is caught within seconds instead of after a retry cycle; a sweep that found the Host waits
   * longer. `force` ignores that pacing for the startup sweep, whose whole point is to answer
   * before the first dial fails.
   */
  private async rediscover(force = false): Promise<void> {
    const host = this.host;
    if (!this.running || !host || this.discovering) return;
    // A dropped socket is not proof that the address moved: DSH restarts on the port it picked,
    // and a transient drop is not a port change. Keep dialling the address discovery last found
    // while the sweep below is rate-limited, so a reconnect on the same port happens on the next
    // retry instead of waiting out the cooldown (issue #19). Only a sweep that finds nothing
    // retires the hint and falls back to the configured URL.
    if (!force && Date.now() < this.nextSweepAt) return;
    this.discovering = true;
    let found = false;
    try {
      const authFlag: { port: number | null } = { port: null };
      const hit = await discoverBridge({
        version: PROTOCOL_VERSION,
        shouldStop: () => !this.running,
        onAuthRequired: (port) => { authFlag.port = port; },
      });
      if (authFlag.port !== null) {
        // The port is a coopanion bridge, but its Host now demands auth it will not grant to a
        // loopback peer — an outdated connector on a newer DSH (issue #21). Say so, so the user
        // upgrades the connector instead of wondering why the pet cannot find DSH.
        host.log.info(
          `DSH bridge on 127.0.0.1:${authFlag.port} answered 401/403; update coopanion-connector-dsh to 0.2.29+ for this DSH version`,
        );
      }
      if (!hit || !this.running || this.connected) return;
      found = true;
      this.rememberPort(hit.port);
      const next = this.urlAtPort(hit.port);
      // The config already names the Host's port: the dial that just failed is not about a moved
      // port, and any older hint is now known to be wrong.
      if (next === this.configuredUrl) {
        this.discoveredUrl = null;
        return;
      }
      this.sweepWait = DISCOVER_RETRY_MS;
      this.nextSweepAt = Date.now() + DISCOVER_COOLDOWN_MS;
      this.discoveredUrl = next;
      host.log.info(`DSH bridge moved to 127.0.0.1:${hit.port}, reconnecting`);
      this.client?.retryNow();
    } catch {
      // A sweep that throws is a sweep that found nothing; the retry loop will come back to it.
    } finally {
      this.discovering = false;
      if (!found && this.running && !this.connected) {
        // Nothing answered anywhere: the address discovery last found is as dead as the rest, so
        // stop dialling it. Come back sooner than a full retry cycle, but not so soon that a DSH
        // nobody started keeps a sweep running half the time.
        this.discoveredUrl = null;
        this.sweepWait = Math.min(this.sweepWait * 2, DISCOVER_MAX_MS);
        this.nextSweepAt = Date.now() + this.sweepWait;
      }
    }
  }

  /** Remembers the port the Host answered on, so the next start can dial it before sweeping. */
  private rememberPort(port: number): void {
    if (!this.cachePath || !Number.isInteger(port) || port < 1) return;
    try {
      writeFileSync(this.cachePath, JSON.stringify({ lastGoodPort: port, seenAt: Date.now() }));
    } catch {
      // A missing or read-only directory only costs the next start one sweep.
    }
  }

  /** The remembered port, when it is recent enough to be worth dialling first; 0 otherwise. */
  private recalledPort(): number {
    if (!this.cachePath) return 0;
    try {
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as { lastGoodPort?: unknown; seenAt?: unknown };
      const port = typeof raw.lastGoodPort === 'number' ? raw.lastGoodPort : 0;
      const seenAt = typeof raw.seenAt === 'number' ? raw.seenAt : 0;
      if (!Number.isInteger(port) || port < 1 || port > 65_535) return 0;
      return Date.now() - seenAt > CACHE_MAX_AGE_MS ? 0 : port;
    } catch {
      return 0;
    }
  }

  /** The port a URL names; 0 when it names none or does not parse. */
  private static portOf(url: string): number {
    try {
      const parsed = new URL(url);
      if (parsed.port) return Number(parsed.port);
      return parsed.protocol === 'wss:' ? 443 : 80;
    } catch {
      return 0;
    }
  }

  private get voice(): SpeakOptions {
    return resolveSpeak(this.opts.cfg);
  }

  /** The synthesis engine the config names, with the Edge defaults for any key it leaves out. */
  private get engine(): TtsEngineConfig {
    return resolveEngine(this.opts.cfg);
  }

  /** Whether a line is split into a sentence pipeline, and where the whole-text threshold sits. */
  private get pipeline(): SentencePipelineConfig {
    return resolvePipeline(this.opts.cfg);
  }

  async start(host: WorldHost): Promise<void> {
    this.running = true;
    this.host = host;
    this.graceUntil = Date.now() + GRACE_MS;
    const latest = host.store.latestCursor();
    this.voiceCursor = latest;
    this.bridgeCursor = latest;
    host.log.info(`fatfish armed, voice=${this.voice.voice}, voiceCursor=${this.voiceCursor}, bridgeCursor=${this.bridgeCursor}`);
    if (this.opts.cfg.bridgeEnabled !== false) {
      // DSH keeps the port it picked across a restart of this app, so the remembered one is dialled
      // first; a stale one costs a single refused connection before the sweep takes over.
      const recalled = this.recalledPort();
      if (recalled) {
        const hint = this.urlAtPort(recalled);
        if (hint !== this.configuredUrl) this.discoveredUrl = hint;
      }
      const client = new DshClient({
        url: () => {
          const target = this.url;
          this.dialingUrl = target;
          return target;
        },
        name: () => this.opts.name?.() ?? 'Coopanion',
        // The switch is the person's. Only when it is on does the Host offer prompts for the pet to
        // answer; otherwise the pet keeps receiving the plain approval/question notices.
        caps: () => (this.opts.cfg.answerForMe === true ? ['answers'] : []),
        onFrame: (frame) => void this.onFrame(frame),
        onState: (connected, session) => {
          const wasConnected = this.connected;
          const previousSession = this.session;
          this.connected = connected;
          this.session = session?.session ?? '';
          this.model = session?.model ?? '';
          if (!connected) this.connectedUrl = null;
          if (connected) {
            this.everConnected = true;
            this.connectedUrl = this.dialingUrl ?? this.url;
            this.rememberPort(FatfishWorld.portOf(this.connectedUrl));
            host.log.info(`DSH bridge connected: session ${session?.session ?? ''}`);
            this.flushPending();
            // The Host owns the pin, so its `ready` is the truth about who owns the bridge.
            //  - A `ready` on a fresh connection may carry a different session because DSH restarted
            //    and lost the pin; re-pick our local one to restore it.
            //  - A `ready` while we were already connected means the Host moved the owner itself —
            //    the person spoke in another session (Host auto-follow clears the pin), or the
            //    pinned session was disposed. Re-picking here would yank the owner straight back and
            //    the person's switch would never take effect, so follow the Host and drop the pin.
            if (this.pinnedSession && session?.session && this.pinnedSession !== session.session) {
              if (wasConnected) {
                host.log.info(`DSH bridge followed Host owner ${session.session}, dropped local pin ${this.pinnedSession}`);
                this.pinnedSession = null;
              } else {
                void this.client?.pick(this.pinnedSession).then((refusal) => {
                  if (refusal) {
                    host.log.warn(`DSH bridge pinned session gone: ${refusal}`);
                    this.pinnedSession = null;
                  }
                });
              }
            }
            // The fresh hand-over session is now bound: send its seed line immediately instead of
            // waiting for the fallback timer. A `ready` for a session other than the one we moved to
            // means the person switched manually, so any hand-over in progress is dropped and re-armed.
            if (this.handoverSeedPending) {
              if (!previousSession || previousSession === this.session) void this.sendHandoverSeed();
              else { this.handoverStarted = false; this.handoverSeedPending = false; }
            }
          } else if (this.discoverOn) {
            // A prompt offered on the old connection died with it; the Host hands it back to the
            // desktop, so keeping the id here would only offer a click that can no longer land.
            this.pendingRequests.clear();
            void this.rediscover();
          }
        },
        log: (level, text) => {
          if (level === 'warn') host.log.warn(text);
          else host.log.info(text);
        },
      });
      this.client = client;
      client.start();
      // The configured URL may already name a port DSH has left. A fresh cache dial runs first, and
      // its failure sweeps through onState within milliseconds of the refused connect — so the
      // unconditional startup sweep is only needed when there is nothing recent to try. Sweeping on
      // every start is thousands of loopback connects in about two seconds, enough for a VPN filter
      // driver that hooks loopback to drop its own kernel (0cloud report on the market thread).
      if (this.discoverOn && !recalled) void this.rediscover(true);
    }
    this.scanTimer = setInterval(() => void this.scan(), SCAN_MS);
    this.scanTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    this.client?.stop();
    this.client = null;
    this.connected = false;
    this.pending.length = 0;
    this.clearTurn();
    this.stopAskRemind();
    this.speechEpoch++;
    this.queuedSpeech = 0;
    await this.speaker.stop();
    this.host = null;
  }

  /**
   * Stops the line being read and drops the ones still queued; the text on the bubble is untouched.
   * `tts_hush` and the person starting to talk both silence the voice this way.
   */
  private hushSpeech(): void {
    this.speaker.hush();
    this.speechEpoch++;
    this.queuedSpeech = 0;
  }

  /**
   * One scan serves both halves. Both cursors start at the newest event, so only lines said after
   * this World started are picked up — a restart replays nothing and hands over nothing old.
   */
  private async scan(): Promise<void> {
    const host = this.host;
    if (!host) return;
    let events: EventEnvelope[];
    try {
      events = host.store.range({ fromCursor: Math.min(this.voiceCursor, this.bridgeCursor) + 1, limit: SCAN_LIMIT });
    } catch {
      return;
    }
    for (const event of events) {
      this.voiceCursor = Math.max(this.voiceCursor, event.cursor);
      this.bridgeCursor = Math.max(this.bridgeCursor, event.cursor);
      if (event.type === PERSON_EVENT || event.type === SPEECH_EVENT) {
        // The person is talking: stop reading aloud before relaying, so the voice does not keep
        // playing into the microphone. ASR only produces this event once a sentence is settled, so
        // it cannot silence the first moment of a hold; it only stops what is still playing.
        if (event.type === SPEECH_EVENT) this.hushSpeech();
        this.relay(event);
        continue;
      }
      if (event.type === SELF_TYPE) {
        const line = lineOf(event, this.opts.cfg.readOptions !== false);
        if (!line) continue;
        if (this.opts.cfg.relayPet === true) this.relaySelf(line, event.cursor);
        // Off by default: the pet's bubble is the app's, and this pack only adds a voice when asked.
        if (this.opts.cfg.ttsEnabled !== true) continue;
        host.log.info(`fatfish speaking: ${line.slice(0, 60)}`);
        this.enqueue(line);
      }
    }
  }

  /**
   * One of the person's lines towards DSH, behind the guards that keep the two mouths from looping.
   * A typed line and a voice-transcribed one read the same; both carry the text in `meta.text`.
   */
  private relay(event: EventEnvelope): void {
    if (this.opts.cfg.relayPerson === false || !this.client) return;
    if (this.handedOver.has(event.cursor)) return;
    const meta = (event.meta ?? {}) as { via?: unknown; text?: unknown; relayed?: unknown };
    // A line this bridge put there came from DSH; sending it back would loop the two mouths.
    if (meta.relayed === true || meta.via === 'dsh') return;
    const text = typeof meta.text === 'string' ? meta.text : event.text;
    if (!text) return;
    void this.sayToDsh(text, event.cursor);
  }

  /**
   * One of the pet's own lines towards DSH, when `relayPet` says so. The line reads the same way
   * the voice half reads it, so what DSH hears is what the bubble said.
   */
  private relaySelf(line: string, cursor: number): void {
    if (this.opts.cfg.relayPet !== true || !this.client) return;
    if (this.handedOver.has(cursor)) return;
    // Silent: the bot has no reason to re-send a line it did not speak, so a
    // receipt would only tempt it into commenting — the very loop `relayPet` risks.
    void this.sayToDsh(line, cursor, false);
  }

  /**
   * One notice for the bot to judge. A notice that cannot be stored is one the person never needed,
   * so the failure is swallowed rather than raised into the socket's message handler.
   *
   * "Mouth only": when another world injects `globalThis.__cooPetSayRaw`, the line goes straight to
   * the bubble and no model call is spent on it. A receipt for a line the person just handed over
   * (`relayed`) stays silent; a failed hand-over still shows so the person notices.
   */
  private pushNotice(text: string, meta: Record<string, unknown>): void {
    const rawSay = (globalThis as { __cooPetSayRaw?: (text: string) => boolean }).__cooPetSayRaw;
    if (rawSay) {
      if (meta.kind !== 'relayed') rawSay(text);
      return;
    }
    void this.host?.pushEvent(
      { type: `${FATFISH_ID}.notice`, source: FATFISH_ID, ts: new Date().toISOString(), text, meta },
      { trigger: 'flush' },
    ).catch(() => {});
  }

  /**
   * The conversation the next line should go into, or null when the pet has no opinion.
   *
   * It is the pinned session when the person pinned one, otherwise null: a targetless line lets the
   * Host deliver to its owner, which is the behaviour a person who never pinned anything expects.
   * This exists so `dsh_send` can pass it and the Host can refuse a conversation that went away
   * instead of silently writing into a different one.
   */
  private get aimedSession(): string | null {
    return this.pinnedSession;
  }

  /**
   * One of the person's lines into DSH, followed by a notice saying the bridge already carried it.
   *
   * Without that notice the bot sees the person's words arrive with no sign that DSH has them, and
   * hands the same line over again with `dsh_send`; DSH then wraps the copy in its own prefix, and
   * the person's one line sits in the conversation twice. A line that provably never left — the
   * bridge was down, the socket refused the write — waits in `pending` instead of being dropped; a
   * line whose fate is unknown (a timeout, a refusal) is reported to the bot, which can re-send it
   * with `dsh_send` if it judges the line never arrived. Receipts are optional (`announce`): the
   * pet's own lines ride silently, since the bot has nothing to re-send and a notice would only
   * invite it to comment.
   *
   * A pinned session is named on the frame, so a pin that was archived underneath us is refused
   * rather than quietly delivered into whatever conversation the Host picked next.
   */
  private async sayToDsh(text: string, sourceCursor: number, announce = true): Promise<void> {
    const client = this.client;
    if (!client) return;
    const outcome = await client.say(text, this.aimedSession ?? undefined);
    if (outcome.ok) {
      this.handedOver.add(sourceCursor);
      if (announce) {
        const shown = text.length > 120 ? `${text.slice(0, 120)}…` : text;
        this.pushNotice(`[DSH] 已把「${shown}」转交给 DSH，不必再转一次。`, { kind: 'relayed', text, cursor: sourceCursor });
      }
      return;
    }
    if (outcome.code === 'unsent') {
      this.hold(text, sourceCursor);
      return;
    }
    if (announce) {
      this.pushNotice(`[DSH] 有一句没有转交成功（${outcome.reason}）。它可能已到达也可能没有；若你认为没到，可用 dsh_send 重发。`, { kind: 'relay-failed', text, cursor: sourceCursor });
    }
  }

  /**
   * One line aside for when the bridge is back; the oldest drops once the queue is full.
   *
   * Queueing only makes sense while a late-starting DSH may still show up (the grace window), or
   * once the bridge has actually connected in this run and could come back. With no DSH installed
   * or enabled, the bridge never connects and voice-only users would pile up sixteen lines and
   * then collect a "dropped" notice per line spoken — so past the grace window, a never-connected
   * bridge lets the line go silently: no queue, no notice, no flush waking the bot.
   */
  private hold(text: string, cursor: number): void {
    if (this.handedOver.has(cursor) || this.pending.some((p) => p.cursor === cursor)) return;
    if (!this.everConnected && Date.now() >= this.graceUntil) return;
    this.pending.push({ text, cursor });
    while (this.pending.length > PENDING_MAX) {
      const dropped = this.pending.shift()!;
      this.pushNotice(`[DSH] 待转交的句子已积到 ${PENDING_MAX} 条，最早的一句被丢下：${dropped.text.slice(0, 60)}`, { kind: 'relay-dropped', text: dropped.text, cursor: dropped.cursor });
    }
  }

  /** The lines the bridge could not carry while it was down, handed over oldest first. */
  private flushPending(): void {
    const waiting = this.pending.splice(0, this.pending.length);
    for (const { text, cursor } of waiting) {
      if (this.handedOver.has(cursor)) continue;
      void this.sayToDsh(text, cursor);
    }
  }

  /** The configured notice level; a missing or unknown value keeps the default, `results`. */
  private get notifyMode(): NotifyMode {
    const mode = this.opts.cfg.notify;
    return mode === 'decisions' || mode === 'all' || mode === 'off' ? mode : 'results';
  }

  /** One notice from DSH, turned into an event for the bot to judge. */
  private async onFrame(frame: HostFrame): Promise<void> {
    if (!this.host) return;
    // The question reminder never wakes the bot, so it is decided before (and independently of)
    // the notice level. `question-end` is the stop signal for an answer, a skip or a timeout.
    if (frame.t === 'question' && this.opts.cfg.askRemind === true) {
      this.startAskRemind();
      return;
    }
    if (frame.t === 'question-end') {
      this.stopAskRemind();
      return;
    }
    if (frame.t === 'turn-start' || frame.t === 'turn-end') this.stopAskRemind();
    // Hand over at the end of a turn that has nearly filled the session's context. Runs before the
    // mouth-only shortcut so handover still works when the pet is acting as a mouth.
    if (frame.t === 'turn-end') void this.maybeHandover(frame.turn, frame.used, frame.size);
    // "Mouth only": when another world injects `__cooPetSayRaw`, decisions go straight to the
    // bubble without waking the bot. Everything else (turn markers, tools) stays silent.
    const rawSay = (globalThis as { __cooPetSayRaw?: (text: string) => boolean }).__cooPetSayRaw;
    if (rawSay) {
      if (frame.t === 'reply') {
        const t = frame.text.trim();
        if (t) {
          this.host?.log.info(`fatfish mouth-only reply (len=${t.length}): ${t.slice(0, 120)}`);
          rawSay(t);
        }
      } else if (frame.t === 'approval') {
        rawSay(`[DSH] 等你批准 ${frame.name}`);
      } else if (frame.t === 'question') {
        rawSay(`[DSH] 等你回答：${frame.text}`);
      } else if (frame.t === 'request') {
        rawSay(this.requestLine(frame));
      } else if (frame.t === 'error') {
        rawSay(`[DSH] 出错：${frame.text}`);
      }
      return;
    }
    // Prompts the Host offered for this pet to answer. The notice carries the request id, the
    // options and the tool to call, so the model can act on the person's words without a lookup.
    if (frame.t === 'request') {
      this.rememberRequest(frame);
      if (this.notifyMode !== 'off') this.pushNotice(this.requestNotice(frame), { kind: frame.kind, request: frame.id });
      return;
    }
    if (frame.t === 'request-end') {
      this.pendingRequests.delete(frame.id);
      return;
    }
    const mode = this.notifyMode;
    if (mode === 'all') this.notifyAll(frame);
    else if (mode === 'results') this.notifyResult(frame);
    else if (mode === 'decisions') this.notifyDecisions(frame);
  }

  /** `all`: one notice per frame, the behaviour before the `notify` setting existed. */
  private notifyAll(frame: HostFrame): void {
    const push = (text: string, meta: Record<string, unknown>): void => this.pushNotice(text, meta);
    switch (frame.t) {
      case 'turn-start':
        push(`[DSH] 第 ${frame.turn} 轮开始。`, { kind: 'turn-start', turn: frame.turn });
        return;
      case 'turn-end':
        push(`[DSH] 第 ${frame.turn} 轮结束（${frame.reason}）。`, { kind: 'turn-end', turn: frame.turn, reason: frame.reason });
        return;
      case 'reply': {
        push(`[DSH] 回复：${frame.text}`, { kind: 'reply', turn: frame.turn });
        return;
      }
      case 'tool':
        push(`[DSH] 调用工具 ${frame.name}${frame.detail ? `，参数 ${frame.detail}` : ''}。`, { kind: 'tool', name: frame.name });
        return;
      case 'approval':
        push(`[DSH] 正在等你批准 ${frame.name}${frame.reason ? `：${frame.reason}` : ''}。`, { kind: 'approval', name: frame.name });
        return;
      case 'question':
        push(`[DSH] 正在等你回答：${frame.text}`, { kind: 'question' });
        return;
      case 'question-end':
        return;
      case 'error':
        push(`[DSH] 出错：${frame.text}`, { kind: 'error' });
        return;
      case 'ready':
      case 'accepted':
      case 'refused':
        return;
    }
  }

  /**
   * The three frames that wait on the person: approvals, questions and errors. Every level that
   * keeps them (`results`, `decisions`) posts the same wording, so it lives here once.
   */
  private pushDecisionNotice(frame: Extract<HostFrame, { t: 'approval' | 'question' | 'error' }>): void {
    switch (frame.t) {
      case 'approval': {
        // A bridge on 0.2.32+ names the session, which matters now that a non-owner session's
        // approval is forwarded too: without it two waiting conversations read as one prompt.
        const where = frame.session ? `（会话 ${frame.session.replace(/^session-/, '').slice(0, 8)}）` : '';
        this.pushNotice(`[DSH] 正在等你批准 ${frame.name}${frame.reason ? `：${frame.reason}` : ''}${where}。`, { kind: 'approval', name: frame.name });
        return;
      }
      case 'question':
        this.pushNotice(`[DSH] 正在等你回答：${frame.text}`, { kind: 'question' });
        return;
      case 'error':
        this.pushNotice(`[DSH] 出错：${frame.text}`, { kind: 'error' });
        return;
    }
  }

  /**
   * Move the bridge on to a fresh DSH session when the current one is nearly full. DSH reports the
   * routed model's context spend in `turn-end` when it can: hand over at `HANDOVER_RATIO`, or after
   * `HANDOVER_TURNS` when it does not. One session hands over at most once; `handoverStarted` is set
   * before the async `newSession()` call so a turn that ends while the new session is being created
   * does not trigger a second creation.
   */
  private async maybeHandover(turn: number, used?: number, size?: number): Promise<void> {
    if (this.handoverStarted) return;
    // The bridge can stay glued to one conversation forever when the person wants it that way.
    // Everything below is gated on the `autoHandover` switch.
    if (this.opts.cfg.autoHandover === false) return;
    // One session hands over at most once — even if the Host's auto-follow yanks us back into it
    // after we had already spawned a replacement. Without this, a session that already turned 480+
    // can hand over every subsequent turn-end once the boolean reset (issue #20).
    const currentSessionId = this.session;
    if (currentSessionId && this.handedOverSessions.has(currentSessionId)) return;
    // DSH's figure is only believable when it fits inside the window. A proxied model folds
    // history upstream, so a Host measuring `tokenMeter.measure()` can report a transcript longer
    // than the window it is compared against — issue #17 saw 1.36M "used" of a 1M window at a real
    // 12.5%, and the pet handed over a conversation that had barely started. An impossible figure
    // is not a full context: ignore it and fall back to the turn count.
    const spend = typeof used === 'number' && Number.isFinite(used) && used >= 0 ? used : undefined;
    const window = typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : undefined;
    const overflow = spend !== undefined && window !== undefined && spend <= window
      ? spend / window >= HANDOVER_RATIO
      : turn >= HANDOVER_TURNS;
    if (!overflow) return;
    this.handoverStarted = true;
    const client = this.client;
    if (!client) { this.handoverStarted = false; return; }
    try {
      const outcome = await client.newSession();
      if (!outcome.ok) { this.handoverStarted = false; return; }
      // Record which session we walked away from, so a later auto-follow back to it does not
      // hand it over a second time.
      if (currentSessionId) this.handedOverSessions.add(currentSessionId);
      // Pin before picking: otherwise the default owner can take over the new session before we bind.
      this.pinnedSession = outcome.session;
      this.session = outcome.session;
      this.handoverSeedPending = true;
      void client.pick(outcome.session);
      setTimeout(() => void this.sendHandoverSeed(), 4000);
    } catch {
      this.handoverStarted = false;
    }
  }

  /**
   * The first line into the fresh session: a short hand-over note. It is sent once the new session
   * is bound (see `onState`) — or, failing that, after the fallback timer above. Either way it
   * clears `handoverStarted` so the next session can hand over again.
   */
  private async sendHandoverSeed(): Promise<void> {
    if (!this.handoverSeedPending) return;
    this.handoverSeedPending = false;
    const seed = '[交接] 新会话。先读 CONSTITUTION.md 和 PARTNER.md,再看 partner/交接.md,然后接着干。';
    // The seed belongs in the conversation just created, so it names it explicitly: a bare say here
    // would race the Host's owner and could land in the conversation being handed over from.
    const outcome = await this.client?.say(seed, this.pinnedSession ?? this.session);
    this.handoverStarted = false;
    if (outcome && !outcome.ok && outcome.code !== 'unsent') {
      this.pushNotice(`[DSH] 交接首句投递失败：${outcome.reason}`, { kind: 'handover-failed' });
    }
  }

  /**
   * `results`: one wake per finished turn. The turn's tool calls are counted silently and its
   * latest reply is held until `turn-end`, so a turn that ran a dozen tools still costs one notice.
   * Approvals, questions and errors break through at once: those are the person's to answer.
   */
  private notifyResult(frame: HostFrame): void {
    switch (frame.t) {
      case 'turn-start':
        this.beginTurn(frame.turn);
        return;
      case 'tool':
        this.countTool();
        return;
      case 'reply':
        this.holdReply(frame.turn, frame.text);
        return;
      case 'turn-end':
        this.flushTurn(frame.turn, frame.reason, false);
        return;
      case 'approval':
      case 'question':
      case 'error':
        this.pushDecisionNotice(frame);
        return;
      case 'question-end':
        return;
      case 'ready':
      case 'accepted':
      case 'refused':
        return;
    }
  }

  /**
   * `decisions`: only the frames that wait on the person — approvals, questions and errors break
   * through; a turn boundary, a reply and a tool call are dropped out of hand. Nothing is counted,
   * held or queued, so a finished turn never costs a wake even when its `turn-end` never arrives.
   *
   * `question-end` and the other non-notice frames stay silent here too (the reminder stop is
   * handled before the mode is read). The `clearTurn` calls drop a turn held before a hot switch
   * away from `results`; the hold timer itself re-checks the mode for a switch with no frames.
   */
  private notifyDecisions(frame: HostFrame): void {
    switch (frame.t) {
      case 'approval':
      case 'question':
      case 'error':
        this.pushDecisionNotice(frame);
        return;
      case 'turn-start':
      case 'turn-end':
      case 'reply':
      case 'tool':
        this.clearTurn();
        return;
      case 'ready':
      case 'accepted':
      case 'refused':
      case 'question-end':
        return;
    }
  }

  /** Opens a turn in `results` mode; a new turn replaces whatever the previous one left pending. */
  private beginTurn(turn: number): void {
    if (this.turnPending?.turn === turn) return;
    this.clearTurn();
    this.turnPending = { turn, reply: null, tools: 0, timer: null };
  }

  /** Counts a tool call silently; its only trace is the count the turn-end notice carries. */
  private countTool(): void {
    if (!this.turnPending) this.turnPending = { turn: 0, reply: null, tools: 0, timer: null };
    this.turnPending.tools++;
  }

  /**
   * Holds the turn's latest reply until `turn-end` arrives, so one finished turn costs one wake
   * instead of two. A turn whose end never arrives still reports its reply after `RESULT_HOLD_MS`.
   */
  private holdReply(turn: number, text: string): void {
    const current = this.turnPending;
    if (!current || (current.turn !== turn && current.turn !== 0)) {
      this.clearTurn();
      this.turnPending = { turn, reply: text, tools: 0, timer: null };
    } else {
      current.turn = turn;
      current.reply = text;
    }
    const pending = this.turnPending!;
    if (pending.timer) clearTimeout(pending.timer);
    const timer = setTimeout(() => {
      if (this.turnPending !== pending) return;
      // A hot switch away from `results` retires the held turn: drop it silently instead of
      // letting the fallback wake the bot with a turn notice the new level does not allow.
      if (this.notifyMode !== 'results') {
        this.clearTurn();
        return;
      }
      this.flushTurn(pending.turn, 'unknown', true);
    }, RESULT_HOLD_MS);
    timer.unref?.();
    pending.timer = timer;
  }

  /**
   * Closes the pending turn as one notice: its reason, its last reply and how many tools ran.
   * `alone` marks a reply reported without a turn-end, so the text does not claim the turn ended.
   */
  private flushTurn(turn: number, reason: string, alone: boolean): void {
    const blend = this.turnPending && (this.turnPending.turn === turn || this.turnPending.turn === 0) ? this.turnPending : null;
    const reply = blend?.reply ?? null;
    const tools = blend?.tools ?? 0;
    this.clearTurn();
    const head = alone
      ? turn > 0
        ? `[DSH] 第 ${turn} 轮有了回复（还没收到结束信号）。`
        : '[DSH] DSH 回复：'
      : `[DSH] 第 ${turn} 轮结束（${reason}）。`;
    const parts = [head];
    if (reply) parts.push(`回复：${reply}`);
    if (tools > 0) parts.push(`本轮调用 ${tools} 次工具。`);
    this.pushNotice(parts.join(' '), { kind: alone ? 'reply' : 'turn-end', turn, reason, tools });
  }

  /** Drops a pending turn and the fallback that would have reported it. */
  private clearTurn(): void {
    const pending = this.turnPending;
    if (pending?.timer) clearTimeout(pending.timer);
    this.turnPending = null;
  }

  /**
   * `askRemind`: a question from DSH is answered by a fixed line instead of a bot wake. The switch
   * is independent of `notify` — a person who turned notices off still wants to hear the prompt.
   * The lines go through `enqueue`, so a hush or a turned-off voice silences them like any other.
   */
  private startAskRemind(): void {
    this.stopAskRemind();
    for (const offset of ASK_REMIND_OFFSETS_MS) {
      const timer = setTimeout(() => this.enqueue(ASK_REMIND_LINE), offset);
      timer.unref?.();
      this.askRemindTimers.push(timer);
    }
  }

  /** Drops whatever is left of the reminder; `question-end`, a new turn and `stop()` all land here. */
  private stopAskRemind(): void {
    for (const timer of this.askRemindTimers) clearTimeout(timer);
    this.askRemindTimers = [];
  }

  /** Keeps only the newest prompts, so a burst of questions cannot grow a list without bound. */
  private rememberRequest(frame: Extract<HostFrame, { t: 'request' }>): void {
    this.pendingRequests.delete(frame.id);
    this.pendingRequests.set(frame.id, frame);
    while (this.pendingRequests.size > 8) {
      const oldest = this.pendingRequests.keys().next().value;
      if (oldest === undefined) break;
      this.pendingRequests.delete(oldest);
    }
  }

  /** One line for the mouth-only path, where there is no model to hand the details to. */
  private requestLine(frame: Extract<HostFrame, { t: 'request' }>): string {
    if (frame.kind === 'approval') return `[DSH] 等你批准 ${frame.tool ?? 'tool'}`;
    const first = frame.questions?.[0];
    return first ? `[DSH] 等你回答：${first.question}` : '[DSH] 等你回答一个问题';
  }

  /**
   * The notice that wakes the pet when DSH is waiting on an approval or a question. It names the
   * request id the Host accepts back, but stops short of telling the model to click: the click is
   * only reachable through `dsh_approve` / `dsh_answer`, which live on a separate switch
   * (`answerForMe`). Without that switch the notice is purely informational — the person has to
   * go click in the DSH pane, and we must not pretend otherwise.
   */
  private requestNotice(frame: Extract<HostFrame, { t: 'request' }>): string {
    if (frame.kind === 'approval') {
      const tool = frame.tool ?? 'tool';
      const reason = frame.reason ? `：${frame.reason}` : '';
      const clickable = this.opts.cfg.answerForMe === true;
      const click = clickable
        ? '人物已经明确表态时，用 dsh_approve 替他点（decision = allowed-once / rejected / cancelled）；没表态就先把问题交给他，让他去 DSH 手动点。'
        : '这是让人物自己去 DSH 窗口点的提示，不要代点；他没表态就别调用 dsh_approve。';
      return `[DSH] 正在等你批准 ${tool}${reason}。请求 id：${frame.id}。${click}`;
    }
    const questions = frame.questions ?? [];
    const single = questions.length === 1 ? questions[0] : undefined;
    const choices = single?.options ?? [];
    const clickable = this.opts.cfg.answerForMe === true;
    const bubble = clickable && single !== undefined && single.multiSelect !== true
      && choices.length >= 1 && choices.length <= 3
      ? '这题有 1–3 个选项：先用 pet_ask 把选项原样放进气泡让人物点，他点完（desktop-pet 会把他选的 label 作为事件回送）或直接打字表态后，再用 dsh_answer 提交他选的 label。没表态就别自己选。\n'
      : '';
    const lines = questions.map((question, index) => {
      const options = question.options?.length
        ? ` 选项：${question.options.map((option) => option.label).join(' / ')}`
        : ' （没有给选项，需要人物自己输入）';
      return `${index + 1}. ${question.question || '(未命名问题)'}（question id：${question.id}）${options}`;
    });
    return `${bubble}[DSH] 正在等你回答。请求 id：${frame.id}。\n${lines.join('\n')}\n` +
      (clickable
        ? '人物表态后，用 dsh_answer 提交他选的 label（原样照抄，不要翻译）；没表态就把问题原样交给人物，别自己选。'
        : '把问题原样交给人物，由他自己去 DSH 窗口作答或在桌面打字表态；不要代点选项。');
  }

  /**
   * Find the prompt a tool call means. Without an id, only a single pending prompt of that kind is
   * unambiguous — otherwise the model gets the ids back and asks again instead of guessing.
   */
  private pickRequest(
    id: string,
    kind: 'approval' | 'question',
  ): { frame: Extract<HostFrame, { t: 'request' }> } | { reason: string } {
    const t = this.t.model;
    if (id) {
      const frame = this.pendingRequests.get(id);
      if (!frame) return { reason: t.answerNoSuchRequest.replace('{id}', id) };
      if (frame.kind !== kind) return { reason: t.answerWrongKind.replace('{id}', id) };
      return { frame };
    }
    const matches = Array.from(this.pendingRequests.values()).filter((frame) => frame.kind === kind);
    if (matches.length === 0) return { reason: t.answerNonePending };
    if (matches.length > 1) {
      return { reason: t.answerPickOne.replace('{ids}', matches.map((frame) => frame.id).join(', ')) };
    }
    return { frame: matches[0] };
  }

  /** Hands one line to the speech chain; returns at once, the line speaks when its turn comes. */
  private enqueue(line: string): void {
    const epoch = this.speechEpoch;
    this.queuedSpeech++;
    this.chain = this.chain
      .then(() => {
        // A hush bumped the epoch while this line waited; it is dropped, not spoken.
        if (epoch !== this.speechEpoch) return;
        this.queuedSpeech = Math.max(0, this.queuedSpeech - 1);
        return this.say(line);
      })
      .catch(() => {});
  }

  private async say(line: string): Promise<void> {
    const host = this.host;
    if (!host || this.opts.cfg.ttsEnabled !== true) return;
    this.speaking = true;
    try {
      const spoken = this.pipeline.enabled
        ? await this.saySentences(line, this.pipeline.maxChars, host)
        : await this.speaker.speak(line, this.voice, (text) => host.log.info(text), this.engine);
      host.log.info(spoken ? 'fatfish played' : 'fatfish skipped (cooldown/off-platform)');
      this.failed = !spoken;
    } finally {
      this.speaking = false;
    }
  }

  /**
   * One line as several clips, the next sentence synthesised while the current one plays: the
   * first sound no longer waits for the whole line, and the seam between two sentences costs only
   * the remaining synthesis time. A line above `maxChars` stays whole instead (late first sound,
   * no seam at all). A hush bumps `speechEpoch`, which drops the rest and the prepared clip.
   */
  private async saySentences(line: string, maxChars: number, host: WorldHost): Promise<boolean> {
    const log = (text: string): void => host.log.info(text);
    const epoch = this.speechEpoch;
    const trimmed = String(line ?? '').trim();
    if (!trimmed) return false;
    const sentences = trimmed.length > maxChars ? [trimmed] : splitSentences(trimmed);
    if (sentences.length <= 1) {
      // Nothing to pipeline: the whole line is one clip, exactly as without the setting.
      return this.speaker.speak(sentences[0] ?? trimmed, this.voice, log, this.engine);
    }
    let next: Promise<PreparedClip | null> = this.speaker.prepare(sentences[0], this.voice, log, this.engine);
    for (let i = 0; i < sentences.length; i++) {
      const prepared = await next;
      if (epoch !== this.speechEpoch) {
        // A hush landed while this sentence was being synthesised: drop it with the rest.
        if (prepared) await this.speaker.discard(prepared);
        return true;
      }
      if (!prepared) return false;
      // The next sentence starts synthesising now, before this one begins to play.
      next = i + 1 < sentences.length
        ? this.speaker.prepare(sentences[i + 1], this.voice, log, this.engine).catch(() => null)
        : Promise.resolve(null);
      if (!(await this.speaker.playPrepared(prepared, log))) {
        const unusable = await next;
        if (unusable) await this.speaker.discard(unusable);
        return false;
      }
    }
    return true;
  }

  tools(): ToolDef[] {
    const t = this.t.model;
    return [
      {
        name: 'dsh_send',
        description: [
          'Hand one line to the DeepSeek Harness conversation this pet is bridged to; DSH treats it as a message from the person.',
          this.opts.cfg.relayPerson !== false
            ? 'The person\'s own lines reach DSH through the bridge itself, and the notice that follows one says it arrived; hand over a line only when you have seen no such notice.'
            : 'The person\'s own lines do not reach DSH on their own: hand over the ones that belong in that conversation, in their own words where you have them.',
          'DSH writes the pet\'s name in a prefix of its own, so text that already carries one arrives inside a second.',
          'The receipt names the conversation that took the line, and the answer to a refused line says why and carries every open conversation, so re-aim with dsh_pick_session instead of trying again blind.',
          'Do not call it to narrate what you are doing.',
        ].join(' '),
        tags: ['speak'],
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', maxLength: SEND_MAX, description: 'What to hand over, in the person\'s own words where you have them.' },
          },
          required: ['text'],
        },
        handler: async (args) => {
          const text = typeof args.text === 'string' ? args.text : '';
          if (!text.trim()) return t.sendFailed.replace('{reason}', 'empty message');
          if (!this.client) return t.sendFailed.replace('{reason}', t.notConnected);
          const outcome = await this.client.say(text, this.aimedSession ?? undefined);
          if (outcome.ok) {
            // The Host names the conversation that took the line: say which one, so the bot can tell
            // its own aim from the Host's fallback when no pin was set.
            return outcome.session ? t.sentInto.replace('{session}', outcome.session) : t.sent;
          }
          const why = outcome.code === 'unsent' ? t.notConnected : outcome.reason;
          return t.sendFailed.replace('{reason}', why);
        },
      },
      {
        name: 'dsh_sessions',
        description: [
          'List every DeepSeek Harness conversation that is open right now, and say which one the pet is aimed at.',
          'Each row leads with the conversation\'s title — the name the person sees in DSH, and the only thing that tells "the bug-fix conversation" apart from "the one about the other repository". Read the titles before choosing: an id and a directory cannot say what a conversation is about.',
          'DSH sends nothing when a person merely switches tabs, so the pet\'s aim can be minutes or hours out of date; ask for this list before handing over a line whenever you are not sure which conversation the person means.',
          'The list marks two things separately: the conversation this pet is aimed at, and the one a line lands in when the pet is not aimed anywhere. They differ after the person speaks somewhere else, and the aim is what a line handed over now will name.',
          'Each row also says whether that conversation is running right now. A running one is still working, so silence from it is work in progress rather than an answer — do not hand it the same request twice just because it has not replied. A Host older than connector 0.2.23 cannot say, and then no state is shown at all; that is not the same as "idle".',
          'dsh_pick_session takes an id from this list, and dsh_new_session starts one that is not on it.',
          'An empty list means there is no conversation to speak into: start one with dsh_new_session instead of sending.',
        ].join(' '),
        tags: ['speak'],
        parameters: { type: 'object', properties: {} },
        handler: async () => {
          if (!this.client) return t.workspacesFailed.replace('{reason}', t.notConnected);
          const list = await this.client.listSessions();
          if (!list) return t.sessionsFailed.replace('{reason}', 'DSH did not answer the session list');
          const open = list.sessions.filter((row) => !row.subagent);
          if (open.length === 0) return t.sessionsEmpty;
          const rows = open.map((row) => {
            // Two separate marks, because they answer two different questions. "Where this pet is
            // aimed" is the pin the bot set; "where a line lands without a pin" is the Host's owner.
            // They disagree right after the person speaks in another conversation, and a single
            // combined mark is how the bot came to announce the wrong one as its own target.
            const marks: string[] = [];
            // Not an `else`: right after dsh_pick_session the Host reports the same session as
            // owner and as pinned, so one row is genuinely both. Suppressing the current mark
            // there left the list with no landing row at all, which reads as "an unpinned line
            // goes nowhere" — the same misreading of this list the two marks exist to prevent.
            if (this.pinnedSession === row.id) marks.push(t.sessionsAimMark);
            if (row.owner) marks.push(t.sessionsCurrentMark);
            if (row.pinned && row.owner) marks.push(t.sessionsPinnedMark);
            // Whether a turn is open right now. An older Host sends no `running` at all, and that
            // is not the same answer as "idle": saying "idle" on its behalf would tell the bot a
            // conversation is free to take a line when nobody has checked. So: report it when the
            // Host reports it, stay silent when it does not.
            if (row.running === true) marks.push(t.sessionsRunningMark);
            else if (row.running === false) marks.push(t.sessionsIdleMark);
            const tail = marks.length > 0 ? `  ${marks.join(' ')}` : '';
            // The title goes first: it is the only field that says what the conversation is about,
            // and a Host older than 0.2.22 sends none, so fall back to the directory it does send.
            const name = row.title && row.title.trim() !== '' ? row.title : t.sessionsUntitled;
            return `- ${name}  ${row.id}  ${row.cwd}${tail}`;
          });
          return t.sessionsDone.replace('{list}', rows.join('\n'));
        },
      },
      {
        name: 'dsh_pick_session',
        description: [
          'Point this pet at a different DeepSeek Harness session, by its id.',
          'Use it when the person names a conversation, and before speaking into one whose id you read from dsh_sessions instead of guessing: a line without a pin follows the Host\'s owner, which DSH never updates when a tab is merely switched.',
          'It only accepts a session that is still open on the DSH side; a closed or unknown id is refused.',
        ].join(' '),
        tags: ['speak'],
        parameters: {
          type: 'object',
          properties: {
            session: { type: 'string', maxLength: 128, description: 'The id of the DSH session to speak into.' },
          },
          required: ['session'],
        },
        handler: async (args) => {
          const session = typeof args.session === 'string' ? args.session : '';
          if (!session.trim()) return '未指定会话 id。';
          if (!this.client) return t.notConnected;
          const refusal = await this.client.pick(session);
          if (refusal) return `切换失败：${refusal}`;
          // Remember the pin locally too: the next line names it, so a Host that later loses the pin
          // refuses instead of quietly writing into whatever conversation it fell back to.
          this.pinnedSession = session;
          this.session = session;
          return `已切换到 DSH 会话 ${session}，之后的话都会送到那里。`;
        },
      },
      {
        name: 'dsh_new_session',
        description: [
          'Start a new DeepSeek Harness conversation and point this pet at it.',
          'Use it when the person asks for a new session, when DSH has no open conversation — for example after they archived them all, which makes dsh_send refuse with "no conversation is open on the DSH side" — or when the work belongs in a different project.',
          'Pass `workspace` with a path or an id from dsh_workspaces to put the conversation in that project; without it the Host uses the current conversation\'s workspace.',
          'The receipt names the new session and the workspace it landed in; words you hand over afterwards go there.',
        ].join(' '),
        tags: ['speak'],
        parameters: {
          type: 'object',
          properties: {
            workspace: {
              type: 'string',
              maxLength: 512,
              description: 'Path or id of the DSH workspace to start the conversation in. Omit to stay in the current one.',
            },
          },
        },
        handler: async (args) => {
          if (!this.client) return t.newSessionFailed.replace('{reason}', t.notConnected);
          const requested = typeof args.workspace === 'string' ? args.workspace.trim() : '';
          const outcome = await this.client.newSession(requested ? requested : undefined);
          if (!outcome.ok) {
            return t.newSessionFailed.replace('{reason}', outcome.reason === 'unsent' ? t.notConnected : outcome.reason);
          }
          // Creating a conversation does not move the Host's owner onto it, so clearing the pin
          // here would send the next line straight back to the previous session. Pin and pick the
          // new one first, and only promise the landing once the Host accepted the switch (#24).
          this.pinnedSession = outcome.session;
          this.session = outcome.session;
          const refusal = await this.client.pick(outcome.session);
          if (refusal) {
            this.pinnedSession = null;
            return t.newSessionSwitchFailed.replace('{session}', outcome.session).replace('{reason}', refusal);
          }
          if (!requested) return t.newSessionDone.replace('{session}', outcome.session);
          // A Host from before this field ignores the request and answers with no workspace at all:
          // report that, instead of a success the caller has no way to check.
          if (!outcome.workspace) return t.newSessionUnverified.replace('{session}', outcome.session);
          if (!looksLikePath(requested) || sameWorkspacePath(outcome.workspace, requested)) {
            return t.newSessionDoneIn.replace('{session}', outcome.session).replace('{workspace}', outcome.workspace);
          }
          return t.newSessionMismatch
            .replace('{session}', outcome.session)
            .replace('{workspace}', outcome.workspace)
            .replace('{requested}', requested);
        },
      },
      {
        name: 'dsh_workspaces',
        description: [
          'List the DeepSeek Harness projects (workspaces) this pet may start a conversation in.',
          'Each row carries a path, an id and how many conversations are open in it; pass either the path or the id as `workspace` to dsh_new_session.',
          'Ask for it before moving work to another project, so the name you pass is one DSH actually has.',
        ].join(' '),
        tags: ['speak'],
        parameters: { type: 'object', properties: {} },
        handler: async () => {
          if (!this.client) return t.workspacesFailed.replace('{reason}', t.notConnected);
          const list = await this.client.listWorkspaces();
          if (!list) return t.workspacesFailed.replace('{reason}', 'DSH did not answer the workspace list');
          if (list.workspaces.length === 0) return t.workspacesEmpty;
          const rows = list.workspaces.map((workspace) =>
            `- ${workspace.path}  id=${workspace.id}  open=${workspace.sessions}${workspace.owner ? '  (current)' : ''}`);
          return t.workspacesDone.replace('{list}', rows.join('\n'));
        },
      },
      // Only present while the person's switch is on: an approval grants a permission on their
      // behalf, so it must not be a default the bot can reach without them turning it on.
      ...(this.opts.cfg.answerForMe === true ? this.answerTools() : []),
      {
        name: 'tts_hush',
        description: [
          'Stop the voice that reads your replies aloud, right now.',
          'Call it when the person asks for silence, asks you to skip the rest of what you were saying, or before a long stretch of quiet work.',
          'It stops the line being spoken and drops the lines still queued; nothing queued after it is spoken.',
          'It affects only the sound; the bubble text is untouched.',
        ].join(' '),
        tags: ['speak'],
        parameters: { type: 'object', properties: {} },
        handler: async () => {
          const wasSpeaking = this.speaking;
          const wasQueued = this.queuedSpeech > 0;
          this.hushSpeech();
          return wasSpeaking || wasQueued ? this.t.hush.stopped : this.t.hush.nothing;
        },
      },
    ];
  }

  /**
   * The click-it-for-me tools, present only while `answerForMe` is on.
   *
   * Both tools act on the request notice that just arrived, not on a guess: the notice carries the
   * request id and the option labels, and the Host refuses a label it never offered. That keeps the
   * pet's click identical to the one the person would have made in the DSH pane.
   */
  private answerTools(): ToolDef[] {
    const t = this.t.model;
    return [
      {
        name: 'dsh_approve',
        description: [
          'Click the DSH permission prompt that is waiting for the person: allow once, reject, or cancel it.',
          'Use it only after the person has said what they want — the approval is theirs, you are the hand that clicks.',
          'The notice names the request id and the tool; without an id it acts only when exactly one approval is waiting.',
          'The receipt says whether the click reached DSH. Do not click to narrate what you are doing.',
        ].join(' '),
        tags: ['speak'],
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', maxLength: 64, description: 'Request id from the notice; may be omitted when only one approval is waiting.' },
            decision: {
              type: 'string',
              enum: ['allowed-once', 'rejected', 'cancelled'],
              description: 'allowed-once approves this one call; rejected denies it; cancelled withdraws the prompt.',
            },
          },
          required: ['decision'],
        },
        handler: async (args) => {
          if (!this.client) return t.answerUnsent;
          const decision =
            args.decision === 'allowed-once' || args.decision === 'rejected' || args.decision === 'cancelled'
              ? args.decision
              : null;
          if (decision === null) return t.answerBadDecision;
          const picked = this.pickRequest(typeof args.id === 'string' ? args.id.trim() : '', 'approval');
          if ('reason' in picked) return picked.reason;
          if (!this.client.answer(picked.frame.id, { decision })) return t.answerUnsent;
          this.pendingRequests.delete(picked.frame.id);
          return t.approved.replace('{tool}', picked.frame.tool ?? 'tool');
        },
      },
      {
        name: 'dsh_answer',
        description: [
          'Answer the DSH question that is waiting for the person, naming option labels exactly as the notice listed them.',
          'Use it only after the person has said which choice they want; if they have not, hand the question to them instead of picking for them.',
          'Each selection names the question id and one or more option labels from the notice; free text goes in custom when no label fits.',
          'The receipt says whether the answer reached DSH.',
        ].join(' '),
        tags: ['speak'],
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', maxLength: 64, description: 'Request id from the notice; may be omitted when only one question is waiting.' },
            selections: {
              type: 'array',
              description: 'One entry per question answered.',
              items: {
                type: 'object',
                properties: {
                  question: { type: 'string', maxLength: 64, description: 'Question id from the notice.' },
                  selected: {
                    type: 'array',
                    items: { type: 'string', maxLength: 200 },
                    description: 'Option labels, copied exactly as the notice printed them.',
                  },
                  custom: { type: 'string', maxLength: 2000, description: 'Free text when none of the labels fits.' },
                },
                required: ['question'],
              },
            },
          },
          required: ['selections'],
        },
        handler: async (args) => {
          if (!this.client) return t.answerUnsent;
          const picked = this.pickRequest(typeof args.id === 'string' ? args.id.trim() : '', 'question');
          if ('reason' in picked) return picked.reason;
          const questions = picked.frame.questions ?? [];
          const offered = Array.isArray(args.selections) ? args.selections : [];
          const answers: Array<{ id: string; selected: string[]; custom?: string }> = [];
          for (const raw of offered) {
            if (typeof raw !== 'object' || raw === null) continue;
            const row = raw as { question?: unknown; selected?: unknown; custom?: unknown };
            const questionId = typeof row.question === 'string' ? row.question.trim() : '';
            const question = questions.find((entry) => entry.id === questionId);
            if (!question) return t.answerUnknownQuestion.replace('{question}', questionId || '(empty)');
            const labels = (question.options ?? []).map((option) => option.label);
            const selected = Array.isArray(row.selected)
              ? row.selected.filter((label): label is string => typeof label === 'string')
              : [];
            const unknown = selected.find((label) => !labels.includes(label));
            if (unknown !== undefined) {
              return t.answerUnknownOption.replace('{option}', unknown).replace('{options}', labels.join(' / '));
            }
            if (question.multiSelect !== true && selected.length > 1) {
              return t.answerSingleChoice.replace('{question}', question.question);
            }
            const custom = typeof row.custom === 'string' && row.custom.trim() ? row.custom.trim() : undefined;
            if (selected.length === 0 && custom === undefined) {
              return t.answerNothingPicked.replace('{question}', question.question);
            }
            answers.push({ id: question.id, selected, ...(custom ? { custom } : {}) });
          }
          if (answers.length === 0) return t.answerNothingPicked.replace('{question}', '(none)');
          if (!this.client.answer(picked.frame.id, { answers })) return t.answerUnsent;
          this.pendingRequests.delete(picked.frame.id);
          return t.answered.replace('{count}', String(answers.length));
        },
      },
    ];
  }

  envPromptVars(): Record<string, string> {
    const t = this.t.model;
    const on = this.opts.cfg.ttsEnabled === true;
    return {
      'dsh.status': !this.client
        ? 'off'
        : this.connected
          ? t.statusConnected.replace('{session}', this.session).replace('{model}', this.model || '—')
          : t.statusOffline,
      'tts.status': !on
        ? 'off'
        : this.failed
          ? 'error'
          : this.speaking
            ? 'speaking'
            : 'ready',
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const t = fatfishText(language);
    return {
      label: t.label,
      lamps: [
        {
          label: t.lamps.bridge,
          state: this.connected ? 'online' : 'offline',
          hint: this.connected ? t.lamps.connected : t.lamps.offline,
        },
        {
          label: t.lamps.speech,
          state: this.opts.cfg.ttsEnabled !== true ? 'offline' : this.failed ? 'error' : this.speaking ? 'loading' : 'online',
          hint: this.opts.cfg.ttsEnabled !== true ? t.lamps.idle : this.failed ? t.lamps.failed : this.speaking ? t.lamps.speaking : t.lamps.idle,
        },
      ],
      panels: panelDecls(),
      config: fatfishConfigGroups(language),
      promptDocs: [
        {
          key: `worlds.${FATFISH_ID}.envPrompt`,
          title: `${t.label} · 环境提示词`,
          description: 'DSH 桥接与语音朗读的常驻事实，以及两种状态的当前值。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'dsh.status', description: '桥接此刻是否连接，连接时带会话与模型名。' },
            { name: 'tts.status', description: '朗读此刻是待命、正在朗读、出错还是关闭。' },
          ],
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'dsh') throw new Error(`unknown panel ${panel}`);
        if (method === 'state') {
          // DSH sends nothing when a person merely switches tabs, so a polled state would keep
          // showing the session this World connected with. Ask the Host for its real owner first.
          if (this.client && this.connected) await this.syncOwner();
          return this.state();
        }
        if (method === 'new') {
          if (!this.client) throw new Error('DSH bridge not connected');
          const outcome = await this.client.newSession();
          if (!outcome.ok) throw new Error(outcome.reason);
          this.pinnedSession = null;
          this.session = outcome.session;
          return { ok: true, session: outcome.session };
        }
        if (method === 'listSessions') {
          if (!this.client || !this.connected) throw new Error('DSH bridge not connected');
          return this.client.listSessions();
        }
        if (method === 'bind') {
          const session = typeof args?.[0] === 'string' ? args[0].trim() : '';
          if (!session) throw new Error('no session id');
          if (!this.client || !this.connected) throw new Error('DSH bridge not connected');
          const refusal = await this.client.pick(session);
          if (refusal) throw new Error(refusal);
          this.pinnedSession = session;
          this.session = session;
          return { ok: true, session };
        }
        if (method === 'unbind') {
          // The pin lives in the Host, so clearing it here alone would leave the pet speaking into
          // the "released" session. Tell the Host, then forget it locally.
          if (this.client && this.connected) {
            const refusal = await this.client.unpin();
            if (refusal) throw new Error(refusal);
          }
          this.pinnedSession = null;
          return { ok: true };
        }
        throw new Error(`unknown ${panel}.${method}`);
      },
    };
  }

  /**
   * Take the Host's current owner as this World's session. Only a `ready` frame updates the
   * session otherwise, and DSH emits nothing when a person switches tabs without speaking — so a
   * polled panel would keep naming the conversation this World connected with.
   */
  private async syncOwner(): Promise<void> {
    const list = await this.client?.listSessions(2500);
    if (!list) return;
    const owner = list.sessions.find((s) => s.owner);
    if (!owner) return;
    this.session = owner.id;
    if (owner.model) this.model = owner.model;
  }

  /** What the WebUI page shows; the protocol revision is part of it so a mismatch is visible. */
  state(): Record<string, unknown> {
    return {
      connected: this.connected,
      url: this.connectedUrl ?? this.url,
      session: this.session,
      model: this.model,
      protocol: PROTOCOL_VERSION,
      pinned: this.pinnedSession,
    };
  }
}

/** One panel, with the state method the WebUI polls. */
function panelDecls(): WorldPanelDecl[] {
  return [{ id: 'dsh', title: 'DSH', getMethods: ['state'] }];
}
