/**
 * One reply panel's socket: hear a question, answer it, say the answer.
 *
 * A turn starts with the page's `start` and the microphone's PCM behind it.
 *
 *  - Setups 1 and 2 hear with Soniox's real-time listener. In `hold` mode the
 *    question ends when the page sends `end`; in `tap` mode it ends at the
 *    listener's own end of speech, called at most 2 s after the last word
 *    (`SPOKEN_TAP_TUNING`) so the speaker can tap once and walk away, unless
 *    the words so far stop on a filler or an opener ("Hey, can you, uh."),
 *    when it waits for the rest (`unfinishedAsk` in `pause-gate.ts`). On a
 *    doc on this board the end of speech must also hold as a pause
 *    (`pause-gate.ts`), because the planning voice asks its questions only
 *    there, so that path keeps the latest end of speech Soniox allows. The
 *    words go to the answerer (the board mic's router), and the spoken part goes to the
 *    setup's voice point by point (`speak-points.ts`), each point's note
 *    sent just before its audio: Soniox TTS for 1, ElevenLabs Flash for 2.
 *  - Setup 3 streams the same PCM to Gemini Live, which calls back into the
 *    same answerer through its `ask_board` tool and speaks the result. A
 *    tapped question is heard by Soniox too when this server has it: its
 *    words show as they are said, and its end of speech asks the board and
 *    ends Gemini's bracketed turn, so the tool call collects an answer
 *    already on its way.
 *  - Setup 4 streams it to an ElevenLabs agent, which takes the turns and
 *    calls back into the same answerer through this server's custom-LLM
 *    route (`agent-turns.ts`).
 *
 * In a meeting the page records, the page sends no audio: its `start` says
 * `ears: 'meeting'`, and setups 1 and 2 hear the meeting's own transcript in
 * place of Soniox (`meeting-ears.ts`), always through the pause gate. A plan's
 * meeting is heard for the planning voice; any meeting is heard for "Claude,
 * …" when the socket proved the owner (`meeting-ask.ts`). The meeting is
 * still heard after the pause: words with no voice in them stop the reply,
 * said or not, and begin the next turn (`cut-in.ts`).
 *
 * `stop` is the page saying the speaker cut in: the voice is aborted at once
 * and whatever it had not sent is never sent.
 *
 * Every callback checks the turn it belongs to, so a slow engine answering an
 * old turn cannot speak over a new one.
 */
import {
  SPOKEN_OUTPUT_RATE,
  SPOKEN_PAUSE_DEFAULT,
  SPOKEN_SETUPS,
  type SpokenClientMessage,
  type SpokenHeldSetups,
  type SpokenMode,
  type SpokenPause,
  type SpokenServerMessage,
  type SpokenSetup,
  parseSpokenClientMessage,
  spokenSetupKey,
} from '@claude-workspaces/core/spoken-reply';
import { markUnprovenActor } from '../review-items/answer-proof.ts';
import type { EngineTurn, TranscriptionEngine, TranscriptionSession } from '../transcribe.ts';
import type { VoiceActor } from '../voice-action.ts';
import type { VoiceContext } from '../voice-prompt.ts';
import { TurnLanguage } from './addressed.ts';
import type { AgentCallbacks } from './agent-llm.ts';
import { type AgentTurns, agentTurnsFor } from './agent-turns.ts';
import { type SpokenAnswer, type SpokenAnswerer, replyMessage } from './answer.ts';
import { cutsIn, unheard } from './cut-in.ts';
import type { ElevenLabsAgent } from './elevenlabs-agent.ts';
import { FillerCue, cueFor } from './filler-cue.ts';
import type { GeminiLive, GeminiLiveSession } from './gemini-live.ts';
import { type MeetingAnswer, type MeetingRoom, SILENT, meetingAnswer } from './meeting-ask.ts';
import { MeetingErrands, withHeld } from './meeting-errands.ts';
import type { HeardSpan } from './one-voice.ts';
import { type GateTimers, PauseGate, foreignNoise, unfinishedAsk } from './pause-gate.ts';
import { speakPoints } from './speak-points.ts';
import type { SpokenTimings } from './timings.ts';
import type { SpokenVoice } from './tts.ts';

export const SPOKEN_INPUT_RATE = 16_000;

/** The language the listener holds a spoken request to; the product has no
 *  per-person setting yet. A short turn heard as another is dropped. */
export const SPOKEN_LANGUAGE = 'en';
/** The listener's tuning for a board question: end of speech called at most
 *  2 s after the last word. It was 500 ms from Bryan's 2 Oct ask, then 1 s
 *  (30 Oct: "it's often cutting me off too soon"), and 1 s still cut him off
 *  (3 Nov: "The voice is stopping often after I say one thing"). A pause to
 *  think in the middle of a request runs past a second; 2 s covers it and
 *  adds at most a second to an answer, where the 3 s maximum a plan uses
 *  would add two to every one. A pause after a filler or an opener waits
 *  longer still (`unfinishedAsk`). Level 2 is already the adapter's default. */
export const SPOKEN_TAP_TUNING = { max_endpoint_delay_ms: 2000 };
/** The pause gate's windows for a tapped board question, unless the page
 *  sends its own: the same 2 s as the listener, so a partial the listener
 *  has not finalized is not ended sooner by the gate. */
export const SPOKEN_TAP_PAUSE: SpokenPause = { finishedMs: 2000, unfinishedMs: 3000 };
/** A tapped turn to one named agent ends at silence alone: the listener's end
 *  of speech does not end it, because the listener calls one in a breath in
 *  mid-sentence, and a fragment sets the agent working on half a request
 *  (Bryan, 30 Nov: "cutting me off before i'm done and starting to work on
 *  it"). 2.5s holds a 1.5s pause with a second to spare; an agent's answer
 *  takes seconds of its own, so the wait costs little. */
export const AGENT_TURN_PAUSE: SpokenPause = { finishedMs: 2500, unfinishedMs: 3500 };
/** On a planning doc the pause gate decides, so the listener waits as long as
 *  Soniox allows and a dangling sentence is not split into two turns. */
export const SPOKEN_PLANNING_TUNING = { max_endpoint_delay_ms: 3000 };

/** Audio held while the listener connects: 20s of 50ms frames. */
const MAX_BUFFERED_FRAMES = 400;

export interface SpokenEngines {
  /** Setups 1 and 2's ears. */
  listener: TranscriptionEngine | null;
  voices: { 1: SpokenVoice | null; 2: SpokenVoice | null };
  gemini: GeminiLive | null;
  /** Setup 1's voice as MP3, for a meeting bot to play (`meeting-claude.ts`). */
  meetingVoice?: SpokenVoice | null;
  /** Setup 4: the agent, and the secret its custom-LLM calls must carry. */
  agent?: { live: ElevenLabsAgent; llmSecret: string } | null;
  /** Built but not run yet, and why — see `SpokenHeldSetups`. */
  held?: SpokenHeldSetups;
}

export function availableSetups(e: SpokenEngines): SpokenSetup[] {
  return SPOKEN_SETUPS.filter((s) =>
    s === 4
      ? Boolean(e.agent)
      : s === 3
        ? e.gemini !== null
        : e.listener !== null && e.voices[s] !== null,
  );
}

export interface SpokenSessionDeps {
  engines: SpokenEngines;
  answerer: SpokenAnswerer;
  timings: SpokenTimings;
  /** Setup 4's route registry; without one setup 4 cannot be answered. */
  agentCallbacks?: AgentCallbacks;
  /** The identity the upgrade proved; the page's claim is used without one. */
  provenActor: VoiceActor | null;
  readOnly: boolean;
  parseContext(raw: unknown): VoiceContext | undefined;
  sendJson(msg: SpokenServerMessage): void;
  sendAudio(pcm: Uint8Array): void;
  /** The pause gate's clock; a test passes a fake one. */
  timers?: GateTimers;
  /** When each turn's words were heard (`one-voice.ts`); `Date.now` absent. */
  now?: () => number;
  /** The meeting recording on `docId`, or null when none is. */
  meetingEars?: (docId: string) => MeetingRoom | null;
  /** The upgrade's person proof named the owner (`meeting-ask.ts`). */
  ownerOnPage?: boolean;
}

const NOBODY: VoiceActor = { id: 'voice-unknown', name: 'unknown', kind: 'known' };

export class SpokenSession {
  private turn = 0;
  private setup: SpokenSetup = 1;
  private mode: SpokenMode = 'hold';
  private context: VoiceContext | undefined;
  /** Unmarked only once a start frame installs the upgrade's proven actor. */
  private actor: VoiceActor = markUnprovenActor({ ...NOBODY });
  /** This turn hears the meeting on its doc, not this socket. */
  private ears = false;
  private room: MeetingRoom | null = null;
  /** This turn's settled words from the page's own microphone. */
  private own: string[] = [];
  /** A meeting turn past its pause: what its voice says, so the room
   *  hearing it is not taken for a cut-in, and whether it asks. */
  private saying: { turn: number; text: string; asks: boolean } | null = null;
  /** The meeting turn whose reply the speaker cut in on. */
  private cut: number | null = null;
  /** This turn's words the listener has not finalized yet. */
  private tail: EngineTurn | null = null;
  /** A listener turn whose unfinalized words a meeting's pause took: its
   *  later frames repeat them, and only what follows is new. */
  private taken: { turn: number; text: string } | null = null;
  /** What the meeting handed to the lead, and its answers not yet said. */
  private readonly errands = new MeetingErrands();
  /** The page's pause setting, from its latest `start`. */
  private pauseTiming: SpokenPause = SPOKEN_PAUSE_DEFAULT;
  /** The page named its own pause windows, on start or since. */
  private pauseAsked = false;

  // Setups 1 and 2: the listener for the current turn.
  private stt: TranscriptionSession | null = null;
  private sttOpening: Promise<TranscriptionSession | null> | null = null;
  private buffered: Uint8Array[] = [];
  /** Audio held while the listener connects, apart from Gemini's own. */
  private sttBuffered: Uint8Array[] = [];
  private finals: string[] = [];
  /** The languages those words were tagged, for `addressed.ts`. */
  private tongues = new TurnLanguage();
  /** When this turn's first word and its last new word were heard. */
  private span: (HeardSpan & { text: string }) | null = null;
  private finishing = false;
  /** A planning doc's turn ends at a confirmed pause (`pause-gate.ts`). */
  private pause: PauseGate | null = null;
  private speaking: AbortController | null = null;
  /** The turn being answered, from its listener's end to its last word. */
  private answering: number | null = null;
  /** Spoken answers waiting to be said, oldest first (`sayAside`). */
  private asides: SpokenAnswer[] = [];
  /** The aside being said, or null. */
  private aside: object | null = null;
  /** A `start` that came while an aside was said: it runs when the last ends. */
  private startAfter: Extract<SpokenClientMessage, { type: 'start' }> | null = null;
  /** The latest turn's slow-answer cue (`filler-cue.ts`), kept for its timing row. */
  private cue: FillerCue | null = null;

  // Setup 3: one Gemini session per socket, reopened only if the mode changes.
  private gemini: GeminiLiveSession | null = null;
  private geminiManual = false;
  private geminiOpening: Promise<GeminiLiveSession | null> | null = null;
  private heardText = '';
  private saidText = '';
  private replied = false;
  private audioOpen = false;
  private dropAudio = false;
  /** A tapped setup-3 question heard by Soniox too: its words show as they
   *  are said, and its end of speech sends the question to the board at once
   *  and ends Gemini's bracketed turn (`askEarly`). Gemini's own ears were
   *  measured on staging at about 1.1s from the last word to its tool call,
   *  with no words shown until then. */
  private geminiEars = false;
  private early: {
    turn: number;
    armed: { cue: FillerCue | null };
    answer: Promise<SpokenAnswer>;
  } | null = null;
  /** The setup-3 turn whose question was tapped, not said (`say`). */
  private tappedTurn = -1;

  // Setup 4: its conversation opens at the first setup-4 start.
  private agentTurns: AgentTurns | null;

  constructor(private readonly deps: SpokenSessionDeps) {
    // Read at call time: the speaker and context of the latest start.
    // A said turn shows "working" only once it is taken as said to the
    // assistant (`addressed.ts`); a tapped one at once.
    this.agentTurns = agentTurnsFor(deps, (t, mic, span) => {
      const working = (): void => deps.sendJson({ type: 'working' });
      if (!mic) working();
      const heardBy = mic ? { mic, span, onAddressed: working } : undefined;
      return deps.answerer.answer(t, this.actor, this.context, false, heardBy);
    });
  }

  open(): void {
    this.deps.sendJson({
      type: 'ready',
      setups: availableSetups(this.deps.engines),
      ...(this.deps.engines.held ? { held: this.deps.engines.held } : {}),
      timings: this.deps.timings.summary(),
    });
  }

  onText(text: string): void {
    const msg = parseSpokenClientMessage(text);
    if (!msg) return;
    switch (msg.type) {
      case 'start':
        this.start(msg);
        return;
      case 'end':
        this.end();
        return;
      case 'stop':
        this.dropAsides();
        this.stopSpeaking();
        return;
      case 'context':
        // A meeting's context names the doc it hears; only a question moves.
        if (!this.ears) this.context = this.deps.parseContext(msg.context);
        return;
      case 'pause':
        this.pauseTiming = msg.pause;
        this.pauseAsked = true;
        this.pause?.retime(msg.pause);
        return;
      case 'say':
        this.say(msg.text);
        return;
      case 'decided':
        this.sayAside(this.deps.answerer.decided(msg.id, msg.ok));
        return;
      case 'timing':
        this.deps.timings.record({
          setup: this.setup,
          delayMs: msg.delayMs,
          ...(msg.endpointMs !== undefined ? { endpointMs: msg.endpointMs } : {}),
          ...(msg.replyMs !== undefined ? { replyMs: msg.replyMs } : {}),
          ...(msg.audioMs !== undefined ? { audioMs: msg.audioMs } : {}),
          ...(msg.noteLeadMs !== undefined ? { noteLeadMs: msg.noteLeadMs } : {}),
          ...(this.cue?.playedMs ? { cueMs: this.cue.playedMs } : {}),
          at: Date.now(),
        });
        this.deps.sendJson({ type: 'timings', summary: this.deps.timings.summary() });
        return;
    }
  }

  onAudio(pcm: Uint8Array): void {
    if (this.setup === 4) {
      this.agentTurns?.audio(pcm);
      return;
    }
    if (this.setup === 3) {
      if (this.gemini) this.gemini.sendAudio(pcm);
      else if (this.geminiOpening && this.buffered.length < MAX_BUFFERED_FRAMES) {
        this.buffered.push(pcm.slice());
      }
      if (!this.geminiEars) return;
    }
    if (this.stt) this.stt.send(pcm);
    else if (this.sttOpening && this.sttBuffered.length < MAX_BUFFERED_FRAMES) {
      this.sttBuffered.push(pcm.slice());
    }
  }

  close(): void {
    this.turn++;
    this.dropAsides();
    this.stopSpeaking();
    this.dropListener();
    this.deps.answerer.close();
    this.gemini?.close();
    this.gemini = null;
    this.agentTurns?.close();
  }

  private start(msg: Extract<SpokenClientMessage, { type: 'start' }>): void {
    // A page that stops an answer says `stop` first, so this one only raced
    // the answer's first audio; the answer goes on and the question follows.
    if (this.aside) {
      this.startAfter = msg;
      return;
    }
    if (this.deps.readOnly) {
      this.deps.sendJson({ type: 'error', message: 'Sign in to use the mic.' });
      return;
    }
    if (!availableSetups(this.deps.engines).includes(msg.setup)) {
      this.deps.sendJson({
        type: 'error',
        message:
          this.deps.engines.held?.[spokenSetupKey(msg.setup)] ??
          `Setup ${msg.setup} is not set up on this server.`,
      });
      return;
    }
    if (msg.ears === 'meeting' && msg.setup > 2) {
      this.deps.sendJson({ type: 'error', message: 'A meeting is heard on setup 1 or 2.' });
      return;
    }
    this.stopSpeaking();
    this.cue = null;
    this.dropListener();
    this.turn++;
    this.setup = msg.setup;
    this.mode = msg.mode;
    this.ears = msg.ears === 'meeting';
    this.pauseTiming = msg.pause ?? SPOKEN_PAUSE_DEFAULT;
    this.pauseAsked = msg.pause !== undefined;
    this.context = this.deps.parseContext(msg.context);
    // A start frame's author is a claim, not a proof: it may comment as it
    // always could, and is marked so the router records no answer for it
    // (`review-items/answer-proof.ts`).
    this.actor = this.deps.provenActor ?? markUnprovenActor({ ...(msg.author ?? NOBODY) });
    this.deps.answerer.address(msg.agent);
    if (msg.setup === 4) this.agentTurns?.start();
    else if (msg.setup === 3) this.startGemini();
    else this.startListening();
    this.sayHeldIfQuiet();
    this.nextAside();
  }

  private end(): void {
    if (this.setup === 4) {
      this.agentTurns?.end();
      return;
    }
    if (this.setup === 3) {
      if (this.geminiEars) return void this.finishListening(this.turn);
      void (this.gemini ? Promise.resolve(this.gemini) : this.geminiOpening)?.then((g) => {
        if (!g) return;
        if (this.geminiManual) g.activityEnd();
        else g.endStream();
      });
      return;
    }
    void this.finishListening(this.turn);
  }

  private stopSpeaking(): void {
    this.cue?.cancel();
    this.speaking?.abort();
    this.speaking = null;
    this.aside = null;
    if (this.setup === 4) this.agentTurns?.stop();
    if (this.setup === 3) {
      this.dropAudio = true;
      if (this.audioOpen) this.deps.sendJson({ type: 'audio-end' });
      this.audioOpen = false;
    }
  }

  // ── Setups 1 and 2 ───────────────────────────────────────────────────────

  private dropListener(): void {
    const s = this.stt;
    this.stt = null;
    this.sttOpening = null;
    this.buffered = [];
    this.sttBuffered = [];
    this.finals = [];
    this.tongues.clear();
    this.span = null;
    this.own = [];
    this.tail = null;
    this.finishing = false;
    this.pause?.cancel();
    this.pause = null;
    void s?.close().catch(() => {});
  }

  private startListening(): void {
    const listener = this.ears ? this.meetingListener() : this.deps.engines.listener;
    if (!listener) {
      if (this.ears)
        this.deps.sendJson({ type: 'error', message: 'No planning meeting is recording here.' });
      return;
    }
    const turn = this.turn;
    // A turn to a named agent never reaches the planning voice, so on a doc
    // it takes the agent's gate, not the planning one.
    const agent = this.deps.answerer.talksToAgent;
    const planning =
      this.ears || (this.mode === 'tap' && !agent && this.deps.answerer.converses(this.context));
    if (planning) {
      this.pause = new PauseGate(
        () => void this.finishListening(turn),
        this.deps.timers,
        this.pauseTiming,
      );
    } else if (this.mode === 'tap') {
      // A tapped question ends at the end of a thought: a finished sentence
      // at the listener's end of speech, as fast as before; one that stops on
      // a filler or an opener waits for the rest (`unfinishedAsk`). Every
      // word is final when it ends there, so the flush is skipped. A turn to
      // a named agent ends at silence alone (`AGENT_TURN_PAUSE`).
      this.pause = new PauseGate(
        () => void this.finishListening(turn, this.tail === null),
        this.deps.timers,
        this.pauseAsked ? this.pauseTiming : agent ? AGENT_TURN_PAUSE : SPOKEN_TAP_PAUSE,
        unfinishedAsk,
        !agent,
      );
    }
    const opening = listener
      .open({
        sampleRate: SPOKEN_INPUT_RATE,
        detectSpeakers: false,
        tuning: planning ? SPOKEN_PLANNING_TUNING : SPOKEN_TAP_TUNING,
        language: SPOKEN_LANGUAGE,
        onTurn: (frame) => {
          if (turn !== this.turn) return;
          const t = this.fresh(frame);
          if (!t) return;
          if (this.finishing && this.ears) this.cutIn(t);
          else this.hear(t);
        },
        onError: (message) => {
          if (turn === this.turn) this.deps.sendJson({ type: 'error', message });
        },
      })
      .then(
        (session) => {
          if (turn !== this.turn) {
            void session.close().catch(() => {});
            return null;
          }
          this.stt = session;
          for (const pcm of this.sttBuffered) session.send(pcm);
          this.sttBuffered = [];
          return session;
        },
        (err: unknown) => {
          if (turn === this.turn) {
            this.deps.sendJson({
              type: 'error',
              message: err instanceof Error ? err.message : 'the listener did not start',
            });
          }
          return null;
        },
      );
    this.sttOpening = opening;
  }

  /** `t` less the words a meeting's pause already took from its turn, or
   *  null when it holds nothing else. */
  private fresh(t: EngineTurn): EngineTurn | null {
    if (this.taken?.turn !== t.turn) return t;
    const text = unheard(t.text, this.taken.text);
    return text ? { ...t, text } : null;
  }

  private hear(t: EngineTurn): void {
    if (foreignNoise(t, SPOKEN_LANGUAGE)) {
      // Not words: its partial leaves the gate, and what came before stays.
      this.tail = null;
      const before = this.finals.join(' ').trim();
      if (before) this.pause?.heard(before, false);
      else this.pause?.cancel();
      return;
    }
    this.tail = t.final ? null : t;
    if (t.final) this.finals.push(t.text);
    if (t.final) this.tongues.add(t.text, t.language);
    if (t.final && t.stream !== 'system') this.own.push(t.text);
    const text = [...this.finals, ...(t.final ? [] : [t.text])].join(' ').trim();
    if (text) this.deps.sendJson({ type: 'heard', text });
    if (text && text !== this.span?.text) {
      const at = (this.deps.now ?? Date.now)();
      this.span = { from: this.span?.from ?? at, to: at, text };
    }
    this.pause?.heard(text, t.final);
  }

  /** The meeting went on after the pause: unless it is the voice heard back,
   *  the reply is stopped, said or not, a question in it is withdrawn, and
   *  this frame begins the next turn. */
  private cutIn(t: EngineTurn): void {
    const was = this.turn;
    const saying = this.saying?.turn === was ? this.saying : null;
    if (!cutsIn(t.text, saying?.text ?? '')) return;
    this.cut = was;
    if (saying?.asks) this.deps.answerer.withdraw();
    this.saying = null;
    this.stopSpeaking();
    this.cue = null;
    this.deps.sendJson({ type: 'cut-in' });
    this.dropListener();
    this.turn++;
    this.startListening();
    this.hear(t);
  }

  private meetingListener(): TranscriptionEngine | null {
    const c = this.context;
    if (c?.surface !== 'doc' || !c.docId || !this.deps.answerer.converses(c)) return null;
    const room = this.deps.meetingEars?.(c.docId) ?? null;
    this.room = room && (room.plan || this.deps.ownerOnPage === true) ? room : null;
    return this.room?.engine ?? null;
  }

  /** `endpointed`: the listener's end of speech already finalized every word,
   *  so the question goes to the answerer now and the socket closes behind
   *  it — the flush is a round trip to Soniox that would only add delay. */
  private async finishListening(turn: number, endpointed = false): Promise<void> {
    if (turn !== this.turn || this.finishing) return;
    this.finishing = true;
    this.answering = turn;
    const session = endpointed ? this.stt : (this.stt ?? (await this.sttOpening));
    if (turn !== this.turn) return;
    // A meeting stays heard until the next `start`, for a cut-in.
    if (!this.ears) {
      this.stt = null;
      this.sttOpening = null;
      // The flush: the last words arrive as a final turn before this resolves.
      if (endpointed) void session?.close().catch(() => {});
      else await session?.close().catch(() => {});
      if (turn !== this.turn) return;
    }
    // A meeting's pause may come before the listener finalized its last
    // words (`pause-gate.ts`); they are this turn's, and only theirs.
    const tail = this.ears ? this.tail : null;
    if (tail) {
      this.finals.push(tail.text);
      if (tail.stream !== 'system') this.own.push(tail.text);
      this.taken = { turn: tail.turn, text: tail.text };
    }
    this.tail = null;
    const text = this.finals.join(' ').trim();
    if (this.ears) this.saying = { turn, text: cueFor(text), asks: false };
    this.deps.sendJson({ type: 'turn-end', text });
    if (this.setup === 3) {
      this.answering = null;
      this.askEarly(text, turn);
    } else await this.answerAndSay(text, turn);
  }

  /** When this turn's words were heard, for a turn the listener heard. */
  private heardSpan(): HeardSpan | undefined {
    return this.span ? { from: this.span.from, to: this.span.to } : undefined;
  }

  /** A choice tapped on the page: answered as if it had been heard. */
  private say(text: string): void {
    if (this.deps.readOnly) return;
    this.stopSpeaking();
    this.cue = null;
    this.dropListener();
    this.turn++;
    if (this.setup === 4) {
      this.agentTurns?.say(text);
      return;
    }
    if (this.setup === 3) {
      this.heardText = '';
      this.saidText = '';
      this.replied = false;
      this.dropAudio = false;
      this.tappedTurn = this.turn;
      const g = this.gemini;
      if (g) g.sendText(text);
      else
        this.deps.sendJson({ type: 'error', message: 'Say it instead — Gemini is not connected.' });
      return;
    }
    this.deps.sendJson({ type: 'turn-end', text });
    void this.answerAndSay(text, this.turn);
  }

  private async answerAndSay(text: string, turn: number): Promise<void> {
    this.answering = turn;
    try {
      await this.answerTurn(text, turn);
    } finally {
      if (this.answering === turn) this.answering = null;
      this.nextAside();
    }
  }

  private async answerTurn(text: string, turn: number): Promise<void> {
    const voice =
      this.setup === 1 || this.setup === 2 ? this.deps.engines.voices[this.setup] : null;
    const { answerer } = this.deps;
    const room = this.ears ? this.room : null;
    // A pause made only to say the lead's answers hears nothing to answer.
    const held = room ? this.errands.take() : [];
    // Armed once the turn is taken as said to the assistant: room talk the
    // judge turns down hears no cue (`addressed.ts`).
    const armed: { cue: FillerCue | null } = { cue: null };
    const addressed = (): void => {
      // A verdict that lands after the speaker went on belongs to no turn.
      if (turn !== this.turn) return;
      armed.cue = room && !text ? null : this.armCue(voice, text, turn);
      if (text) this.deps.sendJson({ type: 'working' });
    };
    if (room) addressed();
    const own: MeetingAnswer = room
      ? text || held.length === 0
        ? await meetingAnswer(answerer, text, this.actor, this.context, {
            room,
            owner: this.deps.ownerOnPage === true,
            own: this.own.join(' '),
          })
        : SILENT
      : await answerer.answer(text, this.actor, this.context, false, {
          span: this.heardSpan(),
          language: this.tongues.top(),
          onAddressed: addressed,
        });
    if (own.awaiting && own.request) {
      this.deps.sendJson({ type: 'doing', label: this.errands.started(own.awaiting, own.request) });
    }
    const answer = withHeld(held, own);
    const asks = answer.asking && answer.spoken !== '';
    if (turn !== this.turn) {
      this.errands.restore(held);
      // Cut in on before it was said: its question was never heard.
      if (this.cut === turn && asks) answerer.withdraw();
      return;
    }
    if (this.saying?.turn === turn) {
      this.saying = { turn, text: `${this.saying.text} ${answer.spoken}`, asks };
    }
    this.deps.sendJson(replyMessage(answer));
    const opened = (await armed.cue?.ready()) === true;
    if (turn !== this.turn) return;
    if (!answer.spoken || !voice) {
      if (opened) this.deps.sendJson({ type: 'audio-end' });
      return;
    }
    await this.speak(voice, answer, turn, opened);
  }

  /** Arm the slow-answer cue for the question just heard, in `voice`. */
  private armCue(voice: SpokenVoice | null, heard: string, turn: number): FillerCue | null {
    this.cue?.cancel();
    this.cue = voice
      ? new FillerCue({
          voice,
          heard,
          live: () => turn === this.turn && !(this.setup === 3 && this.dropAudio),
          sendJson: this.deps.sendJson,
          sendAudio: this.deps.sendAudio,
          ...(this.deps.timers ? { timers: this.deps.timers } : {}),
        })
      : null;
    return this.cue;
  }

  /** Said unasked — a failed review write, or the lead's answer arriving
   *  later (`lead-answer.ts`). Written now, and said in the order it came: a
   *  second answer waits for the first rather than cutting it off, and every
   *  answer waits while the speaker talks or their question is answered. A
   *  page listens again while the lead works (Bryan, 3 Nov), so a listener
   *  that has heard nothing yet is let go for the answer, and the page opens
   *  the next one when the answer has been said. Setups 3 and 4 speak through
   *  their own sessions, so an aside there borrows setup 1's or 2's voice
   *  when this server has one. */
  sayAside(answer: SpokenAnswer | null): void {
    if (!answer) return;
    this.deps.sendJson(replyMessage(answer));
    if (answer.spoken && this.asideVoice()) this.asides.push(answer);
    this.nextAside();
  }

  private asideVoice(): SpokenVoice | null {
    const { voices } = this.deps.engines;
    // A socket reopened only to hear an answer has had no `start`.
    return (
      (this.setup === 1 || this.setup === 2 ? voices[this.setup] : null) ?? voices[1] ?? voices[2]
    );
  }

  /** Say the oldest waiting aside if nothing is in its way. With none left,
   *  the question a page asked to start meanwhile begins. */
  private nextAside(): void {
    if (this.aside || this.speaking || this.answering === this.turn) return;
    const listening = this.stt !== null || this.sttOpening !== null;
    if (listening && !this.idleEars()) return;
    const voice = this.asideVoice();
    const answer = this.asides.shift();
    if (!voice || !answer) {
      const held = this.startAfter;
      this.startAfter = null;
      if (held) this.start(held);
      return;
    }
    this.stopSpeaking();
    if (listening) this.dropListener();
    const mine = {};
    this.aside = mine;
    void this.speak(voice, answer, ++this.turn).finally(() => {
      if (this.aside === mine) this.aside = null;
      this.nextAside();
    });
  }

  /** The reader stopped voice, or left: what waits to be said is not said. */
  private dropAsides(): void {
    this.asides = [];
    this.startAfter = null;
  }

  /** A board question's listener is open and has heard not a word. */
  private idleEars(): boolean {
    if (this.ears || (this.setup !== 1 && this.setup !== 2)) return false;
    return !this.finishing && this.finals.length === 0 && this.tail === null;
  }

  /** The lead's answer to `queueId`. One a meeting asked for has its minute
   *  noted now and is said at the next pause (`meeting-errands.ts`); any
   *  other is an aside. */
  sayLead(queueId: string, a: SpokenAnswer): void {
    const done = this.room ? this.errands.answered(queueId, a) : null;
    if (!done || !this.room) {
      this.sayAside(a);
      return;
    }
    if (done.note) this.room.note(done.note, done.about);
    this.deps.sendJson({ type: 'doing', label: done.label });
    this.sayHeldIfQuiet();
  }

  /** Nobody is mid-sentence and nothing is being said: a held answer is
   *  said now, as a pause of its own, rather than at a pause that may not come. */
  private sayHeldIfQuiet(): void {
    if (!this.ears || !this.errands.waiting || this.finishing || this.speaking) return;
    if (this.finals.length > 0 || this.tail !== null || this.pause?.armed) return;
    void this.finishListening(this.turn);
  }

  private async speak(
    voice: SpokenVoice,
    answer: SpokenAnswer,
    turn: number,
    opened = false,
  ): Promise<void> {
    const ctl = new AbortController();
    this.speaking = ctl;
    try {
      await speakPoints({
        voice,
        points: answer.points,
        signal: ctl.signal,
        live: () => turn === this.turn,
        sendJson: this.deps.sendJson,
        sendAudio: this.deps.sendAudio,
        opened,
      });
    } catch (err) {
      if (!ctl.signal.aborted) {
        this.deps.sendJson({
          type: 'error',
          message: err instanceof Error ? err.message : 'the voice failed',
        });
      }
    } finally {
      if (this.speaking === ctl) this.speaking = null;
    }
  }

  // ── Setup 3 ──────────────────────────────────────────────────────────────

  private startGemini(): void {
    const live = this.deps.engines.gemini;
    if (!live) return;
    // With Soniox beside it, Soniox's end of speech ends Gemini's turn too, so
    // Gemini runs bracketed, as for a held question.
    this.geminiEars = this.mode === 'tap' && this.deps.engines.listener !== null;
    const manual = this.mode === 'hold' || this.geminiEars;
    this.heardText = '';
    this.saidText = '';
    this.replied = false;
    this.dropAudio = false;
    this.early = null;
    if (this.geminiEars) this.startListening();
    if (this.gemini && this.geminiManual === manual) {
      if (manual) this.gemini.activityStart();
      return;
    }
    this.gemini?.close();
    this.gemini = null;
    this.geminiManual = manual;
    // Audio said while the session connects is held and sent once it is up,
    // after the turn's start, as setups 1 and 2 hold theirs.
    const mine: { session: GeminiLiveSession | null } = { session: null };
    const opening = live
      .open({
        manual,
        events: {
          onInputText: (t) => {
            this.heardText += t;
            if (!this.geminiEars)
              this.deps.sendJson({ type: 'heard', text: this.heardText.trim() });
          },
          onOutputText: (t) => {
            this.saidText += t;
          },
          onToolCall: (id, request) => void this.answerGemini(id, request),
          onAudio: (pcm) => {
            if (this.dropAudio) return;
            if (!this.audioOpen) {
              this.audioOpen = true;
              this.deps.sendJson({ type: 'audio-start', sampleRate: SPOKEN_OUTPUT_RATE });
            }
            this.deps.sendAudio(pcm);
          },
          onTurnComplete: () => this.geminiTurnDone(),
          onInterrupted: () => {
            if (this.audioOpen) this.deps.sendJson({ type: 'audio-end' });
            this.audioOpen = false;
          },
          onError: (message) => this.deps.sendJson({ type: 'error', message }),
          onClose: () => {
            if (this.gemini === mine.session) this.gemini = null;
          },
        },
      })
      .then(
        (s) => {
          mine.session = s;
          this.gemini = s;
          this.geminiOpening = null;
          if (manual) s.activityStart();
          for (const pcm of this.buffered) s.sendAudio(pcm);
          this.buffered = [];
          return s;
        },
        (err: unknown) => {
          this.geminiOpening = null;
          this.buffered = [];
          this.deps.sendJson({
            type: 'error',
            message: err instanceof Error ? err.message : 'Gemini did not start',
          });
          return null;
        },
      );
    this.geminiOpening = opening;
  }

  /** Setup 3's question, heard by Soniox: asked of the board now, and
   *  collected by the tool call Gemini makes for the same words. */
  private askEarly(text: string, turn: number): void {
    // Gemini's turn is bracketed, and this is its end.
    void (this.gemini ? Promise.resolve(this.gemini) : this.geminiOpening)?.then((g) => {
      if (turn === this.turn) g?.activityEnd();
    });
    if (!text) return;
    const armed = this.armedOnAddress(text, turn);
    this.early = {
      turn,
      armed,
      answer: this.deps.answerer.answer(text, this.actor, this.context, false, {
        mic: true,
        span: this.heardSpan(),
        language: this.tongues.top(),
        onAddressed: armed.addressed,
      }),
    };
  }

  /** The cue and "working" of a setup-3 turn, held until the turn is taken
   *  as said to the assistant (`addressed.ts`). */
  private armedOnAddress(
    text: string,
    turn: number,
  ): { cue: FillerCue | null; addressed: () => void } {
    const armed = {
      cue: null as FillerCue | null,
      addressed: (): void => {
        if (turn !== this.turn) return;
        armed.cue = this.armCue(this.cueVoice(), text, turn);
        this.deps.sendJson({ type: 'working' });
      },
    };
    return armed;
  }

  /** Gemini says nothing while the board answers, so the cue is said in
   *  this server's own voice. */
  private cueVoice(): SpokenVoice | null {
    return this.deps.engines.voices[1] ?? this.deps.engines.voices[2];
  }

  private async answerGemini(id: string, request: string): Promise<void> {
    const turn = this.turn;
    const early = this.early?.turn === turn ? this.early : null;
    this.early = null;
    let armed = early?.armed ?? null;
    let pending = early?.answer;
    if (!pending) {
      // Gemini called the question over first: Soniox's turn is moot, but
      // when it heard the words is still what another page matches on.
      const span = this.heardSpan();
      if (this.geminiEars) this.dropListener();
      const text = this.heardText.trim() || request;
      this.deps.sendJson({ type: 'turn-end', text });
      const asked = this.deps.answerer.verbatim ? text : request || text;
      const onAsk = this.armedOnAddress(text, turn);
      armed = onAsk;
      // Gemini asks for a tapped question too; only a said one is judged.
      const heardBy =
        this.tappedTurn === turn
          ? { onAddressed: onAsk.addressed }
          : { mic: true, span, language: this.tongues.top(), onAddressed: onAsk.addressed };
      pending = this.deps.answerer.answer(asked, this.actor, this.context, false, heardBy);
    }
    const answer = await pending;
    if (turn !== this.turn) return;
    this.replied = true;
    this.deps.sendJson(replyMessage(answer));
    // The model speaks the answer as one stream, so there is no point to
    // align a note with: every note goes before the tool result that starts
    // the voice, which keeps each one ahead of its point.
    answer.points.forEach((p, i) => {
      if (p.note) this.deps.sendJson({ type: 'note', point: i, text: p.note });
    });
    if (await armed?.cue?.ready()) this.audioOpen = true;
    const session = this.gemini ?? (await this.geminiOpening);
    session?.answerTool(id, { spoken: answer.spoken, asking: answer.asking });
  }

  private geminiTurnDone(): void {
    if (this.audioOpen) this.deps.sendJson({ type: 'audio-end' });
    this.audioOpen = false;
    const said = this.saidText.trim();
    if (!this.replied && said) {
      // The model answered without asking the board — say what it said, so
      // the panel never shows a voice with no words.
      this.deps.sendJson({
        type: 'reply',
        spoken: said,
        detail: [],
        points: [{ say: said }],
        asking: false,
        route: 'gemini',
      });
    }
    if (this.replied || said) {
      this.heardText = '';
      this.saidText = '';
      this.replied = false;
    }
  }
}
