/** Text of this World, in the app language: the bridge half, the voice half, and the pack around them. */
import type { Language } from 'cortico/core/language.ts';
import { en } from './en.ts';
import { zh } from './zh.ts';

export interface FatfishText {
  label: string;
  lamps: {
    // the bridge lamp
    bridge: string;
    connected: string;
    offline: string;
    // the voice lamp
    speech: string;
    speaking: string;
    idle: string;
    failed: string;
  };
  /** The WebUI panel: where the bridge listens and which conversation its notices belong to. */
  panel: {
    title: string;
    desc: string;
    url: string;
    session: string;
    model: string;
    protocol: string;
    /** "Pin to current session" button label. */
    bind: string;
    /** "Unpin" button label. */
    unbind: string;
    /** "Refresh test" button label — force-read bridge state to verify session/model refreshed. */
    testRefresh: string;
    /** Chip label shown when pinned to a fixed session. */
    pinned: string;
    /** Row label shown when DSH default owner differs from the pinned one. */
    following: string;
    /** Shown when the bridge is down (bind disabled; picker shows it on failure). */
    notConnected: string;
    /** Bind succeeded, argument is session id. */
    bound: (session: string) => string;
    /** Bind failed prefix (error reason appended). */
    bindFailed: string;
    /** Unbind succeeded. */
    unbound: string;
    /** Unbind failed prefix. */
    unbindFailed: string;
    /** Test refresh succeeded — shows current session/model, optionally with diff flags. */
    testResult: (session: string, model: string, sessionChanged?: boolean, modelChanged?: boolean) => string;
    /** Test refresh failed (bridge not reachable). */
    testFailed: string;
    /** "New session" button label — starts a DSH conversation when none is open. */
    newSession: string;
    /** New session succeeded, argument is the session id. */
    created: (session: string) => string;
    /** New session failed prefix (error reason appended). */
    createFailed: string;
    /** "Pick a session" toggle button label — opens the list of live DSH sessions. */
    pickSession: string;
    /** Label of the same button while the list is open. */
    pickHide: string;
    /** Shown inside the picker when DSH reports no live session. */
    noSessions: string;
    /** Shown inside the picker when the Host never answered the list request. */
    listFailed: string;
    /** Marker on the row the pet currently speaks into. */
    current: string;
    /** Marker on the row that is DSH's default owner. */
    owner: string;
  };
  config: {
    // the bridge group
    bridgeTitle: string;
    bridgeEnabled: string;
    bridgeEnabledHint: string;
    url: string;
    urlHint: string;
    discover: string;
    discoverHint: string;
    relayPerson: string;
    relayPersonHint: string;
    relayPet: string;
    relayPetHint: string;
    notify: string;
    notifyHint: string;
    /** The `results` row: one notice per finished turn plus what needs the person. */
    notifyResults: string;
    /** The `decisions` row: only approvals, questions and errors; turns and replies are dropped. */
    notifyDecisions: string;
    /** The `all` row: one wake per frame. */
    notifyAll: string;
    /** The `off` row: DSH never wakes the bot. */
    notifyOff: string;
    /** The question reminder: a fixed line instead of a bot wake. */
    askRemind: string;
    askRemindHint: string;
    /** The switch that lets the pet answer DSH approvals and question cards. */
    answerForMe: string;
    answerForMeHint: string;
    /** When false the bridge stays glued to one conversation, never handovers. */
    autoHandover: string;
    autoHandoverHint: string;
    // the voice group
    voiceTitle: string;
    ttsEnabled: string;
    ttsEnabledHint: string;
    engine: string;
    engineHint: string;
    /** The `edge` row: the built-in service, the default. */
    engineEdge: string;
    /** The `http` row: a server of the person's own. */
    engineHttp: string;
    httpUrl: string;
    httpUrlHint: string;
    speed: string;
    speedHint: string;
    fallbackEdge: string;
    fallbackEdgeHint: string;
    timeoutMs: string;
    timeoutMsHint: string;
    sentencePipeline: string;
    sentencePipelineHint: string;
    sentencePipelineMaxChars: string;
    sentencePipelineMaxCharsHint: string;
    preset: string;
    presetHint: string;
    /** The row that means "use the four settings below". */
    presetCustom: string;
    voice: string;
    voiceHint: string;
    rate: string;
    rateHint: string;
    pitch: string;
    pitchHint: string;
    volume: string;
    volumeHint: string;
    readOptions: string;
    readOptionsHint: string;
  };
  /** The `tts_hush` receipt. */
  hush: { stopped: string; nothing: string };
  /** What the bot reads; the tool receipts. */
  model: {
    notConnected: string;
    sent: string;
    /** `dsh_send` succeeded and the Host named the conversation that took the line. */
    sentInto: string;
    sendFailed: string;
    statusConnected: string;
    statusOffline: string;
    /** `dsh_sessions` listed the open conversations; `{list}` is one line per conversation. */
    sessionsDone: string;
    /** `dsh_sessions` found nothing to speak into. */
    sessionsEmpty: string;
    /** `dsh_sessions` could not read them; `{reason}` says why. */
    sessionsFailed: string;
    /** Row marker: a line without a pin lands in this conversation. */
    sessionsCurrentMark: string;
    /** Row marker: the pet itself is aimed here, so its next line names this conversation. */
    sessionsAimMark: string;
    /** Row marker: the conversation is pinned on the Host side too. */
    sessionsPinnedMark: string;
    /**
     * Shown in place of a conversation's title when it has none yet — either the Host is older
     * than connector 0.2.22 and cannot send titles, or nobody has spoken in that conversation, so
     * DSH has not named it. The id and directory are still printed beside it.
     */
    sessionsUntitled: string;
    /**
     * Row marker: a turn is open in that conversation right now.
     *
     * Without it a bot cannot tell a conversation that is still thinking from one that never
     * answered, and repeats itself into a busy session or treats silence as a refusal.
     */
    sessionsRunningMark: string;
    /** Row marker: nothing is running there, so a line handed over now will be picked up fresh. */
    sessionsIdleMark: string;
    /** `dsh_new_session` succeeded; `{session}` is the conversation the Host made. */
    newSessionDone: string;
    /** `dsh_new_session` succeeded in a workspace the pet named; `{workspace}` is its path. */
    newSessionDoneIn: string;
    /** `dsh_new_session` answered without a workspace, so the request cannot be confirmed. */
    newSessionUnverified: string;
    /** `dsh_new_session` landed elsewhere than the path the pet asked for. */
    newSessionMismatch: string;
    /** `dsh_workspaces` listed the projects; `{list}` is one line per project. */
    workspacesDone: string;
    /** `dsh_workspaces` found none. */
    workspacesEmpty: string;
    /** `dsh_workspaces` could not read them; `{reason}` says why. */
    workspacesFailed: string;
    /** `dsh_new_session` failed; `{reason}` is DSH's own wording. */
    newSessionFailed: string;
    /** The session was created but the Host refused to make it the target; `{reason}` says why. */
    newSessionSwitchFailed: string;
    /** `dsh_approve` found no approval waiting. */
    answerNonePending: string;
    /** Several prompts are pending and the call named none; `{ids}` lists them. */
    answerPickOne: string;
    /** The named request id is unknown or already closed. */
    answerNoSuchRequest: string;
    /** A question was answered with `dsh_approve`, or an approval with `dsh_answer`. */
    answerWrongKind: string;
    /** A selection names a question id the notice never offered. */
    answerUnknownQuestion: string;
    /** A selection names a label the options do not contain; `{options}` lists the real ones. */
    answerUnknownOption: string;
    /** One label per question where the question is single-choice. */
    answerSingleChoice: string;
    /** Neither a label nor free text was given for a question. */
    answerNothingPicked: string;
    /** `decision` was not one of the three the Host accepts. */
    answerBadDecision: string;
    /** The bridge was down, so the answer never left. */
    answerUnsent: string;
    /** `dsh_approve` succeeded; `{tool}` is the tool that was approved. */
    approved: string;
    /** `dsh_answer` succeeded; `{count}` answers were submitted. */
    answered: string;
  };
}

const TABLE: Record<'zh' | 'en', FatfishText> = { zh, en };

/** The table for `language`; every other language reads English. */
export function fatfishText(language: Language = 'zh'): FatfishText {
  return language === 'zh' ? TABLE.zh : TABLE.en;
}
