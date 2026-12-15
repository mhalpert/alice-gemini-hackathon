import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type JobContext,
  ServerOptions,
  cli,
  defineAgent,
  voice,
} from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import {
  type NoiseCancellationOptions,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  RoomEvent,
  type TrackPublication,
} from '@livekit/rtc-node';
import { calllog, installCrashLogging, startCallLog } from '../calllog.ts';
import {
  buildAutomaticActivityDetection,
  loadConfig,
  type NoiseCancelMode,
  resolveTavusConfig,
} from './config.ts';
import {
  createRoomModeSwitcher,
  parseShopperRoomMode,
  ROOM_MODE_ATTRIBUTE,
  voiceSettingsForRoom,
  type RealtimeSessionLike,
  type RoomModeSwitcher,
} from './roommode.ts';
import {
  AppContextSender,
  type CameraStatusValue,
  hasActiveCameraTrack,
  isCameraTrackPublication,
  normalizeCameraAttr,
  readInitialCameraStatus,
  sendRealtimeContext,
} from './context.ts';
import { createBitPicker } from './bits.ts';
import { createRevealSequencer } from './extras.ts';
import { createToolFiller } from './filler.ts';
import {
  applyRealtimeSessionPatches,
  getSpeechControl,
  STAGE_DIRECTION_RE,
  type SpeechInfo,
  createRepeatDetector,
  sendInterimToolNote,
} from './patches.ts';
import { BAG_RESULT_TOLD_RE, createToolResultNudger } from './nudge.ts';
import { setCallSimMedia } from '../media/simflags.ts';
import { createPreTalk } from './pretalk.ts';
import { createReconnectGuard, LIVE_CONN_OPTIONS } from './reconnect.ts';
import { createBudgetAsk, createHeldFollowUp, createRackFollowUp, createRebagFollowUp, createStallRecovery } from './followups.ts';
import {
  createReplayDetector,
  createSpontaneousTurnGuard,
  isPromptingWireEvent,
  judgeForReplay,
  REPLAY_MIN_CHARS,
  REPLAY_MIN_CHARS_PROMPTED,
} from './spontaneous.ts';
import { startLibraryRefreshSchedule } from '../library/schedule.ts';

/** Every line waits this long before it is heard. */
const FIRST_WORD_HOLD_MS = 120;
/** After the shopper's mic goes quiet, their words take about this long to arrive. */
const MIC_LIVE_TAIL_MS = 1_500;

/** How long a self-started turn may play before it is cut, in case a shopper transcript is late. */
const SPONTANEOUS_BLOCK_GRACE_MS = 30;

/** Shopper attribute set by the call page's "Internal testing" switch (see server.ts /api/token). */
export const INTERNAL_TEST_ATTRIBUTE = 'internal_test';
import { createBagClaimGuard } from './bagguard.ts';
import { createOrderController } from './order.ts';
import { createPageSender } from './page.ts';
import { GREETING_INSTRUCTIONS, buildSystemPrompt } from './prompt.ts';
import {
  createSilenceCheckIn,
  isShopperClosing,
  LIVE_MAX_CHECKINS_PER_CALL,
  LIVE_SILENCE_COOLDOWN_MS,
  LIVE_SILENCE_FIRST_MS,
  LIVE_SILENCE_LOOKING_MS,
  type SilenceCheckIn,
} from './silence.ts';
import { createCallStateStore } from './state.ts';
import {
  endStaleTavusConversations,
  startTavusAvatar,
  type TavusAvatarHandle,
} from './tavus.ts';
import { createAgentTools, resolveTryOnExtras } from './tools.ts';
import { createVisionController } from './vision.ts';
import { createWalkthroughController, isExpressModeState } from './walkthrough.ts';

const { Behavior, FunctionResponseScheduling } = google.realtime;

export function attachCameraStatusWatcher(params: {
  roomName: string;
  room: JobContext['room'];
  shopper: RemoteParticipant;
  appContext: AppContextSender;
  onStatusChange?: (status: CameraStatusValue, source: string) => void;
  log?: (room: string, ev: string, data?: Record<string, unknown>) => void;
}): { initialStatus: CameraStatusValue; cleanup: () => void } {
  const { roomName, room, shopper, appContext, onStatusChange } = params;
  const logFn = params.log ?? calllog;
  let lastStatus: CameraStatusValue | null = null;

  const emitIfChanged = (next: CameraStatusValue, source: string) => {
    if (next === lastStatus) return;
    lastStatus = next;
    logFn(roomName, 'camera', { status: next, source });
    appContext.sendCameraStatus(next);
    onStatusChange?.(next, source);
  };

  const onAttributesChanged = (
    changedAttributes: Record<string, string>,
    participant: Participant,
  ) => {
    if (participant.identity !== shopper.identity) return;
    // The call page reports which mic it uses and whether it hears speech (see call.js mic check).
    const micKeys = ['mic', 'mic_processing', 'mic_heard'].filter((k) => k in changedAttributes);
    if (micKeys.length > 0) {
      logFn(roomName, 'shopper_mic', Object.fromEntries(micKeys.map((k) => [k, changedAttributes[k]])));
    }
    if (!('camera' in changedAttributes)) return;
    const next = normalizeCameraAttr(changedAttributes.camera) ?? 'off';
    emitIfChanged(next, 'attribute');
  };

  const onTrackSubscribed = (
    _track: RemoteTrack,
    pub: RemoteTrackPublication,
    participant: RemoteParticipant,
  ) => {
    if (participant.identity !== shopper.identity) return;
    if (!isCameraTrackPublication(pub)) return;
    emitIfChanged(pub.muted ? 'off' : 'on', 'track_subscribed');
  };

  const onTrackMuted = (pub: TrackPublication, participant: Participant) => {
    if (participant.identity !== shopper.identity) return;
    if (!isCameraTrackPublication(pub)) return;
    emitIfChanged('off', 'track_muted');
  };

  const onTrackUnmuted = (pub: TrackPublication, participant: Participant) => {
    if (participant.identity !== shopper.identity) return;
    if (!isCameraTrackPublication(pub)) return;
    emitIfChanged('on', 'track_unmuted');
  };

  const onTrackUnpublished = (pub: RemoteTrackPublication, participant: RemoteParticipant) => {
    if (participant.identity !== shopper.identity) return;
    if (!isCameraTrackPublication(pub)) return;
    const next: CameraStatusValue = hasActiveCameraTrack(shopper) ? 'on' : 'off';
    emitIfChanged(next, 'track_unpublished');
  };

  const onTrackUnsubscribed = (
    _track: RemoteTrack,
    pub: RemoteTrackPublication,
    participant: RemoteParticipant,
  ) => {
    if (participant.identity !== shopper.identity) return;
    if (!isCameraTrackPublication(pub)) return;
    const next: CameraStatusValue = hasActiveCameraTrack(shopper) ? 'on' : 'off';
    emitIfChanged(next, 'track_unsubscribed');
  };

  room.on(RoomEvent.ParticipantAttributesChanged, onAttributesChanged);
  room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
  room.on(RoomEvent.TrackMuted, onTrackMuted);
  room.on(RoomEvent.TrackUnmuted, onTrackUnmuted);
  room.on(RoomEvent.TrackUnpublished, onTrackUnpublished);
  room.on(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);

  const initialStatus = readInitialCameraStatus(shopper);
  emitIfChanged(initialStatus, 'initial');

  return {
    initialStatus,
    cleanup: () => {
      room.off(RoomEvent.ParticipantAttributesChanged, onAttributesChanged);
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      room.off(RoomEvent.TrackMuted, onTrackMuted);
      room.off(RoomEvent.TrackUnmuted, onTrackUnmuted);
      room.off(RoomEvent.TrackUnpublished, onTrackUnpublished);
      room.off(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
    },
  };
}

export interface StoreRoomModuleLike {
  setCallRoom?: (room: string | null) => void;
  endCall?: () => void | Promise<void>;
}

export async function endStoreCall(
  roomName: string,
  opts?: {
    reason?: string;
    clearReviewState?: () => void;
    endCall?: () => void | Promise<void>;
    loadStoreModule?: () => Promise<StoreRoomModuleLike | null>;
    log?: (room: string, ev: string, data?: Record<string, unknown>) => void;
  },
): Promise<boolean> {
  const logFn = opts?.log ?? calllog;

  try {
    opts?.clearReviewState?.();
  } catch {
    // Clearing local review state must never prevent store endCall or throw.
  }

  let endCallFn: (() => void | Promise<void>) | undefined;
  if (opts && 'endCall' in opts) {
    endCallFn = opts.endCall;
  } else {
    const loadStore =
      opts?.loadStoreModule ??
      (async () => {
        const modPath = '../store/index.ts';
        return (await import(modPath)) as StoreRoomModuleLike;
      });
    try {
      const storeMod = await loadStore();
      if (typeof storeMod?.endCall === 'function') {
        endCallFn = storeMod.endCall;
      }
    } catch {
      endCallFn = undefined;
    }
  }

  if (typeof endCallFn !== 'function') {
    logFn(roomName, 'store_end_call', {
      ...(opts?.reason ? { reason: opts.reason } : {}),
      called: false,
    });
    return false;
  }

  try {
    await endCallFn();
    logFn(roomName, 'store_end_call', {
      ...(opts?.reason ? { reason: opts.reason } : {}),
      called: true,
      ok: true,
    });
    return true;
  } catch (err) {
    logFn(roomName, 'store_end_call', {
      ...(opts?.reason ? { reason: opts.reason } : {}),
      called: true,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export interface EndCallRoomLike {
  on(event: RoomEvent, listener: (...args: any[]) => void): unknown;
  off(event: RoomEvent, listener: (...args: any[]) => void): unknown;
}

export interface EndCallSessionLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
}

export function attachEndCallCleanup(params: {
  roomName: string;
  room: EndCallRoomLike;
  session: EndCallSessionLike;
  getShopperIdentity: () => string | null;
  isSessionStarted?: () => boolean;
  clearReviewState?: () => void;
  endCall?: () => void | Promise<void>;
  loadStoreModule?: () => Promise<StoreRoomModuleLike | null>;
  log?: (room: string, ev: string, data?: Record<string, unknown>) => void;
}): {
  trigger: (reason: string) => Promise<boolean>;
  cleanup: () => void;
} {
  const trigger = (reason: string): Promise<boolean> =>
    endStoreCall(params.roomName, {
      reason,
      clearReviewState: params.clearReviewState,
      ...('endCall' in params ? { endCall: params.endCall } : {}),
      ...(params.loadStoreModule ? { loadStoreModule: params.loadStoreModule } : {}),
      log: params.log,
    });

  const onParticipantDisconnected = (participant: RemoteParticipant) => {
    const shopperId = params.getShopperIdentity();
    if (!shopperId || participant?.identity !== shopperId) return;
    void trigger('participant_disconnected');
  };

  const onSessionClose = () => {
    if (params.isSessionStarted && !params.isSessionStarted()) return;
    void trigger('session_close');
  };

  params.room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
  params.session.on(voice.AgentSessionEventTypes.Close, onSessionClose);

  return {
    trigger,
    cleanup: () => {
      params.room.off(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
      params.session.off?.(voice.AgentSessionEventTypes.Close, onSessionClose);
    },
  };
}

export async function bindStoreCallRoom(
  roomName: string,
  opts?: {
    loadStoreModule?: () => Promise<StoreRoomModuleLike | null>;
    log?: (room: string, ev: string, data?: Record<string, unknown>) => void;
  },
): Promise<boolean> {
  const logFn = opts?.log ?? calllog;
  const loadStore =
    opts?.loadStoreModule ??
    (async () => {
      const modPath = '../store/index.ts';
      return (await import(modPath)) as StoreRoomModuleLike;
    });

  try {
    const storeMod = await loadStore();
    if (typeof storeMod?.setCallRoom === 'function') {
      storeMod.setCallRoom(roomName);
      return true;
    }
    logFn(roomName, 'session_error', {
      source: 'store_room',
      error: new Error('store module does not export setCallRoom'),
    });
    return false;
  } catch (err) {
    logFn(roomName, 'session_error', {
      source: 'store_room',
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return false;
  }
}

export interface MediaWarmModuleLike {
  warmMedia?: () => Promise<void>;
  setCallRoom?: (room: string | null) => void;
}

export async function warmCallMedia(
  roomName: string,
  opts?: {
    loadMediaModule?: () => Promise<MediaWarmModuleLike | null>;
    log?: (room: string, ev: string, data?: Record<string, unknown>) => void;
  },
): Promise<boolean> {
  const logFn = opts?.log ?? calllog;
  const loadMedia =
    opts?.loadMediaModule ??
    (async () => {
      const modPath = '../media/index.ts';
      return (await import(modPath)) as MediaWarmModuleLike;
    });

  try {
    const mediaMod = await loadMedia();
    if (typeof mediaMod?.warmMedia === 'function') {
      await mediaMod.warmMedia();
      return true;
    }
    logFn(roomName, 'session_error', {
      source: 'media_warm',
      error: new Error('media module does not export warmMedia'),
    });
    return false;
  } catch (err) {
    logFn(roomName, 'session_error', {
      source: 'media_warm',
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return false;
  }
}

export interface NoiseCancelModuleLike {
  BackgroundVoiceCancellation?: () => NoiseCancellationOptions;
  NoiseCancellation?: () => NoiseCancellationOptions;
}

export interface NoiseCancelResolution {
  mode: NoiseCancelMode;
  requested: NoiseCancelMode;
  noiseCancellation?: NoiseCancellationOptions;
}

export async function resolveNoiseCancellation(
  roomName: string,
  requestedMode: NoiseCancelMode,
  opts?: {
    loadModule?: () => Promise<NoiseCancelModuleLike | null>;
    log?: (room: string, ev: string, data?: Record<string, unknown>) => void;
  },
): Promise<NoiseCancelResolution> {
  if (requestedMode === 'off') {
    return { mode: 'off', requested: 'off' };
  }

  const logFn = opts?.log ?? calllog;
  const loadModule =
    opts?.loadModule ??
    (async () => {
      const modName = '@livekit/noise-cancellation-node';
      return (await import(modName)) as NoiseCancelModuleLike;
    });

  try {
    const mod = await loadModule();
    const factoryName =
      requestedMode === 'bvc' ? 'BackgroundVoiceCancellation' : 'NoiseCancellation';
    const factory = mod?.[factoryName];
    if (typeof factory !== 'function') {
      throw new Error(`noise cancellation module does not export ${factoryName}`);
    }
    const noiseCancellation = factory();
    if (!noiseCancellation || typeof noiseCancellation !== 'object') {
      throw new Error(`${factoryName}() returned an invalid noise cancellation config`);
    }
    return {
      mode: requestedMode,
      requested: requestedMode,
      noiseCancellation,
    };
  } catch (err) {
    logFn(roomName, 'session_error', {
      source: 'noise_cancel',
      mode: requestedMode,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return { mode: 'off', requested: requestedMode };
  }
}

export interface StartableSessionLike {
  start: (opts: {
    agent: voice.Agent;
    room: JobContext['room'];
    inputOptions?: { noiseCancellation?: NoiseCancellationOptions };
    outputOptions?: { audioEnabled?: boolean };
  }) => Promise<void>;
}

export async function startSessionWithNoiseCancel(params: {
  roomName: string;
  session: StartableSessionLike;
  agent: voice.Agent;
  room: JobContext['room'];
  requestedMode: NoiseCancelMode;
  outputOptions?: { audioEnabled?: boolean };
  loadModule?: () => Promise<NoiseCancelModuleLike | null>;
  log?: (room: string, ev: string, data?: Record<string, unknown>) => void;
}): Promise<{ mode: NoiseCancelMode; requested: NoiseCancelMode }> {
  const { roomName, session, agent, room, requestedMode, outputOptions } = params;
  const logFn = params.log ?? calllog;
  const resolved = await resolveNoiseCancellation(roomName, requestedMode, {
    loadModule: params.loadModule,
    log: logFn,
  });

  const baseOutput = outputOptions ? { outputOptions } : {};

  let activeMode: NoiseCancelMode = resolved.mode;
  if (resolved.noiseCancellation) {
    try {
      await session.start({
        agent,
        room,
        inputOptions: {
          noiseCancellation: resolved.noiseCancellation,
        },
        ...baseOutput,
      });
    } catch (err) {
      logFn(roomName, 'session_error', {
        source: 'noise_cancel',
        mode: resolved.mode,
        error: err instanceof Error ? err : new Error(String(err)),
      });
      activeMode = 'off';
      await session.start({
        agent,
        room,
        ...baseOutput,
      });
    }
  } else {
    await session.start({
      agent,
      room,
      ...baseOutput,
    });
  }

  logFn(roomName, 'noise_cancel', {
    mode: activeMode,
    ...(activeMode !== requestedMode ? { requested: requestedMode, fallback: true } : {}),
  });

  return { mode: activeMode, requested: requestedMode };
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const config = loadConfig();
    const roomName = ctx.room.name || ctx.job.room?.name || 'unknown';

    startCallLog(roomName);
    const uninstallCrashLogging = installCrashLogging(roomName);
    if (!resolveTryOnExtras()) {
      calllog(roomName, 'tryon_extras_unavailable', {});
    }
    await bindStoreCallRoom(roomName);
    void warmCallMedia(roomName).catch((err) => {
      calllog(roomName, 'session_error', {
        source: 'media_warm',
        error: err instanceof Error ? err : new Error(String(err)),
      });
    });

    const tavusConfig = resolveTavusConfig(config);
    const staleTavusCleanup = tavusConfig.enabled
      ? endStaleTavusConversations({
          roomName,
          apiKey: tavusConfig.apiKey!,
          log: calllog,
        })
      : null;

    const onParticipantDisconnected = (participant: RemoteParticipant) => {
      calllog(roomName, 'participant_left', { identity: participant.identity });
    };
    const onRoomDisconnected = (reason: unknown) => {
      calllog(roomName, 'room_disconnected', { reason });
    };
    ctx.room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
    ctx.room.on(RoomEvent.Disconnected, onRoomDisconnected);

    let activeRealtimeSession: unknown = undefined;

    const modelOptions: ConstructorParameters<typeof google.realtime.RealtimeModel>[0] = {
      apiKey: config.googleApiKey,
      model: config.modelLive,
      voice: config.geminiVoice,
      language: config.language,
      modalities: ['AUDIO' as never],
      outputAudioTranscription: {},
      inputAudioTranscription: {
        languageCodes: ['en-US'],
      },
      realtimeInputConfig: {
        automaticActivityDetection: buildAutomaticActivityDetection(config.vad) as never,
      },
      toolBehavior: Behavior.NON_BLOCKING,
      connOptions: LIVE_CONN_OPTIONS,
      ...(process.env.ALICE_LIVE_NO_SCHEDULING === '1'
        ? {}
        : { toolResponseScheduling: FunctionResponseScheduling.WHEN_IDLE }),
      // Trial only: ALICE_LIVE_THINKING=MINIMAL|LOW|MEDIUM|HIGH sets Gemini 4 Live's thinking level.
      ...(process.env.ALICE_LIVE_THINKING?.trim()
        ? { thinkingConfig: { thinkingLevel: process.env.ALICE_LIVE_THINKING.trim().toUpperCase() as never } }
        : {}),
    };

    const model = new google.realtime.RealtimeModel(modelOptions);

    // Track if Alice already delivered the rack line or occasion-vs-item question while show_rack ran,
    // so the delayed show_rack tool response is delivered SILENT instead of triggering a repeat turn.
    let rackActive = false;
    const RACK_OR_FORK_RE =
      /\boff the racks?\b|\bpulled (?:a few |some |a couple (?:of )?)?(?:things|pieces|items|options)\b|\bdressing for (?:an|a specific) occasion\b|\bone (?:specific|key) (?:item|piece)\b|\bhunting for (?:one )?(?:specific|key)\b/i;

    // Trial: cut off turns Gemini starts on its own with nothing new to answer
    // (ALICE_SPONTANEOUS_GUARD=0 disables). See spontaneous.ts.
    const turnGuard = process.env.ALICE_SPONTANEOUS_GUARD === '0' ? null : createSpontaneousTurnGuard();
    let shopperActivityCount = 0;
    // Which sentence Alice is answering, and whether the shopper said something new over her: then a
    // question she was just finishing is already settled and must not hold tools.
    let latestUtterance: string | undefined;
    let utteranceAtTurnStart: string | undefined;
    let utteranceAtBudgetGate: string | undefined;
    let shopperSpokeDuringTurn = false;
    const followUpReply = (opts: { instructions: string }) => {
      silenceCheckInRef?.onExternalReply();
      // The framework queues a reply behind the current line, even one nobody can hear.
      const control = getSpeechControl(activeRealtimeSession);
      if (control?.isMuted()) return control.askNow(opts.instructions);
      return sessionRef?.generateReply(opts);
    };
    const preTalk = createPreTalk();
    let aliceSpeaking = false;
    let waitingResults: Array<{ callId: string; name: string; output: string }> = [];
    const deliverWaitingResults = () => {
      const control = getSpeechControl(activeRealtimeSession);
      const results = waitingResults;
      waitingResults = [];
      results.forEach((result, i) => {
        // One request for a line, about the last result, and none for a bag she has already read out.
        const ask = i === results.length - 1 && !(result.name === 'add_to_bag' && bagAlreadyTold);
        calllog(roomName, 'result_delivered_after_line', { tool: result.name, ask });
        if (ask) silenceCheckInRef?.onExternalReply();
        control?.deliverResult({ ...result, heard: true, ask });
      });
    };
    let bagFilled = false;
    let bagAlreadyTold = false;
    const isHoldingWords = () => getSpeechControl(activeRealtimeSession)?.isHolding() ?? false;
    const heldFollowUp = createHeldFollowUp({ room: roomName, generateReply: followUpReply, isBusy: isHoldingWords });
    const rackFollowUp = createRackFollowUp({
      room: roomName,
      generateReply: followUpReply,
      isRackLine: (text) => RACK_OR_FORK_RE.test(text),
      isBusy: isHoldingWords,
    });
    /** Skips the framework's queue whenever she is muted, held back or stalled. */
    const replyNow = (opts: { instructions: string }) => {
      const control = getSpeechControl(activeRealtimeSession);
      if (!control) return followUpReply(opts);
      silenceCheckInRef?.onExternalReply();
      control.askNow(opts.instructions);
    };
    const budgetAsk = createBudgetAsk({
      room: roomName,
      generateReply: (opts) => (getSpeechControl(activeRealtimeSession)?.isHolding() ? replyNow(opts) : followUpReply(opts)),
    });
    const toolsRunning = new Set<string>();
    const tryOnRunning = new Set<string>();
    const rebagFollowUp = createRebagFollowUp({
      room: roomName,
      generateReply: followUpReply,
      isBusy: () => toolsRunning.size > 0,
    });
    const stallRecovery = createStallRecovery({
      room: roomName,
      generateReply: replyNow,
      isBusy: () => toolsRunning.size > 0,
      isShopperTalking: () => isShopperMicLive(),
    });
    const reconnectGuard = createReconnectGuard({
      room: roomName,
      getSession: () => activeRealtimeSession,
      resendState: () => void callState.pushSummary(),
      generateReply: replyNow,
    });
    const noteShopperActivity = (utteranceId?: string) => {
      if (utteranceId) latestUtterance = utteranceId;
      if (!utteranceId || utteranceId !== utteranceAtTurnStart) shopperSpokeDuringTurn = true;
      if (turnGuard && !turnGuard.onShopperActivity(utteranceId)) return;
      shopperActivityCount += 1;
      rackFollowUp.onShopperActivity();
    };
    const onWireEvent = (summary: Record<string, unknown>) => {
      if (isPromptingWireEvent(summary)) turnGuard?.onPromptSent();
    };
    // Live speech text (streams ahead of playback): spots a replayed line in a self-started turn,
    // and tells whether she has already said the rack line when the rack result goes out.
    const replayDetector = createReplayDetector();
    let liveTurnText = '';
    let watchForReplay = false;
    let replayMinChars = REPLAY_MIN_CHARS;
    let checkInTurnPending = false;
    const cutIfReplay = () => {
      if (!watchForReplay || !replayDetector.isReplay(liveTurnText, replayMinChars)) return;
      watchForReplay = false;
      calllog(roomName, 'replay_cut', { text: liveTurnText.slice(0, 200) });
      void sessionRef?.interrupt({ force: true });
    };
    const onSpeechText = (piece: string) => {
      liveTurnText += piece;
      rackFollowUp.onSpeechText(piece);
      cutIfReplay();
    };
    // A turn Gemini starts on its own while the shopper still owes an answer to Alice's question
    // (a replay, the question again, or the shopper's answer made up) is dropped before playback.
    const shouldDropTurn = (previousText: string) => {
      if (!turnGuard || turnGuard.isPrompted()) return false;
      if (!/\?["'\u201d\u2019)\]]*\s*$/.test(previousText)) return false;
      calllog(roomName, 'spontaneous_turn_dropped', { after: previousText.slice(-80) });
      return true;
    };
    // Her first words are held back until they are clearly new: cutting a replay after it had started
    // was heard as a stutter ("Sam,", "I'm").
    let lastMutedAskAt = 0;
    /** A muted line that was meant to answer something: ask for the real answer right away. */
    const askInstead = (instructions: string) => {
      if (Date.now() - lastMutedAskAt < 6_000) return;
      lastMutedAskAt = Date.now();
      silenceCheckInRef?.onExternalReply();
      getSpeechControl(activeRealtimeSession)?.askNow(instructions);
    };
    const judgeSpeech = (text: string, info: SpeechInfo) => {
      const gate = budgetAsk.judge(text, info);
      if (gate) {
        if (gate === 'drop') calllog(roomName, 'budget_gate_muted', { text: text.slice(0, 200) });
        return gate;
      }
      if (STAGE_DIRECTION_RE.test(text)) {
        calllog(roomName, 'stage_direction_dropped', { text: text.slice(0, 200) });
        return 'drop';
      }
      if (!turnGuard || checkInTurnPending) return 'play';
      const early = preTalk.judge(text, info);
      if (early === 'wait') return 'wait';
      if (early === 'stale') {
        calllog(roomName, 'stale_work_dropped', { text: text.slice(0, 200) });
        askInstead(
          'The looks are already on screen, so that line was not played. Present them now from the build_outfits result: one tight sentence per look, your favourite, then ask which one catches their eye.',
        );
        return 'drop';
      }
      const prompted = turnGuard.isPrompted();
      // A tool call often follows her first word within milliseconds: a beat of patience lets the
      // call win, so that word is not heard and then cut ("Let's").
      if (!info.complete && info.waitedMs < FIRST_WORD_HOLD_MS) return 'wait';
      const answer = judgeForReplay(text, info, { prompted, detector: replayDetector });
      if (answer === 'drop') {
        calllog(roomName, 'replay_dropped', { text: text.slice(0, 200), prompted, held_ms: info.waitedMs });
        if (prompted) {
          askInstead(
            'You were repeating a line you already said, so it was not played. Say what comes next instead, in one or two short sentences: if a tool result just came in, tell them what is in it; otherwise answer what the shopper said last.',
          );
        }
      } else if (answer === 'play' && info.waitedMs > 400) calllog(roomName, 'speech_held', { held_ms: info.waitedMs });
      return answer;
    };
    // Leak guard (patches.ts SPEECH_LEAK_RE): stop a turn that turns into tool or prompt talk.
    const onSpeechLeak = (spoken: string) => {
      calllog(roomName, 'speech_leak_cut', { spoken });
      try {
        void sessionRef?.interrupt({ force: true });
      } catch (err) {
        calllog(roomName, 'session_error', { source: 'speech_leak', error: err instanceof Error ? err : new Error(String(err)) });
      }
    };

    // Patch every RealtimeSession as soon as the model creates it (before WebSocket traffic begins).
    const origCreateSession = model.session.bind(model);
    model.session = (sessionOpts) => {
      const rtSession = origCreateSession(sessionOpts);
      activeRealtimeSession = rtSession;
      applyRealtimeSessionPatches(rtSession, {
        room: roomName,
        onWireEvent,
        // Evaluated when the final show_rack result is about to be sent. Alice often says the rack
        // line after the tool has finished but before its result is delivered (results wait for
        // her to stop talking), so the "already said it" window stays open until this point.
        // The rack result always goes in silently: asking for a reply here made Gemini 4 replay
        // her whole intro or ask its question twice. If she has not said the rack line by then,
        // rackFollowUp asks for exactly that line.
        shouldSilenceToolResult: (fr) => {
          if (fr.name === 'add_to_bag') return bagAlreadyTold;
          if (fr.name !== 'show_rack') return false;
          if (rackActive) rackFollowUp.onRackReady();
          rackActive = false;
          return true;
        },
        onSpeechLeak,
        onSpeechText,
        shouldDropTurn,
        judgeSpeech,
      });
      return rtSession;
    };

    const appContext = new AppContextSender({
      send: (text) => {
        if (activeRealtimeSession) {
          sendRealtimeContext(activeRealtimeSession, text);
        }
      },
    });

    let shopperIdentity: string | null = null;
    // Live mic level from the room: the only early sign that the shopper has started talking.
    let shopperMicLive = false;
    let shopperMicLiveAt = 0;
    let latencyLoggedFor = 0;
    const onActiveSpeakers = (speakers: Array<{ identity: string }>) => {
      const live = speakers.some((s) => s.identity === shopperIdentity);
      if (live || shopperMicLive) shopperMicLiveAt = Date.now();
      shopperMicLive = live;
    };
    ctx.room.on(RoomEvent.ActiveSpeakersChanged, onActiveSpeakers);
    const isShopperMicLive = () => shopperMicLive || Date.now() - shopperMicLiveAt < MIC_LIVE_TAIL_MS;
    const toolAbort = new AbortController();

    const page = createPageSender({
      room: ctx.room,
      roomName,
      shopperIdentity: () => shopperIdentity,
      log: calllog,
    });

    let toolFillerRef: ReturnType<typeof createToolFiller> | null = null;

    const callState = createCallStateStore({
      roomName,
      appContext,
      onExpressChange: (express) => {
        if (express) {
          toolFillerRef?.cancelAll();
        }
      },
      log: calllog,
    });

    const vision = config.vision
      ? createVisionController({
          roomName,
          intervalMs: config.visionFrameMs,
          getRealtimeSession: () => activeRealtimeSession,
        })
      : null;

    let sessionRef: voice.AgentSession | null = null;
    let silenceCheckInRef: SilenceCheckIn | null = null;
    const bitPicker = createBitPicker({
      getUsedIds: () => callState.get().usedBitIds,
      markUsed: (bitId) => callState.dispatch({ type: 'record_bit_used', bitId }),
    });

    const resultNudger = createToolResultNudger({
      room: roomName,
      generateReply: followUpReply,
      log: calllog,
    });

    // Trial: steps in when Alice says she is adding to the bag but no add_to_bag call follows.
    const bagGuard =
      process.env.ALICE_BAG_GUARD === '0'
        ? null
        : createBagClaimGuard({
            room: roomName,
            generateReply: followUpReply,
            getKnownSizes: () =>
              Object.entries(callState.get().sizes)
                .map(([k, v]) => `${k}:${v}`)
                .join(', '),
            log: calllog,
          });

    const revealSequencer = createRevealSequencer({
      room: roomName,
      sendTryOnReady: (payload) => page.send('tryOnReady', payload),
      sendReveal: (payload) => page.send('reveal', payload),
      generateReply: (opts) => {
        silenceCheckInRef?.onExternalReply();
        return sessionRef?.generateReply(opts);
      },
      log: calllog,
    });

    const walkthrough = createWalkthroughController({
      room: roomName,
      page,
      generateReply: (opts) => {
        silenceCheckInRef?.onExternalReply();
        return sessionRef?.generateReply(opts);
      },
      isExpress: () => isExpressModeState(callState.get()),
      // Also true once it is on screen: the image can land just before the last piece is done.
      isTryOnRequested: () => {
        const { pickedLook, revealsDone } = callState.get();
        return tryOnRunning.size > 0 || (pickedLook !== null && revealsDone.includes(pickedLook));
      },
      log: calllog,
    });

    const repeatDetector = createRepeatDetector({
      room: roomName,
      log: calllog,
    });

    const toolFiller = createToolFiller({
      room: roomName,
      bitPicker,
      isSuppressed: () => callState.get().express,
      generateReply: (opts) => {
        silenceCheckInRef?.onExternalReply();
        return sessionRef?.generateReply(opts);
      },
      sendWorkingNote: (params) => sendInterimToolNote(activeRealtimeSession, params),
      log: calllog,
    });
    toolFillerRef = toolFiller;

    const silenceCheckIn = createSilenceCheckIn({
      // A short wait is safe because a due check-in holds off while the shopper's mic is live
      // (their words only arrive once they finish, so a plain timer talked over long answers).
      firstDelayMs: LIVE_SILENCE_FIRST_MS,
      lookingDelayMs: LIVE_SILENCE_LOOKING_MS,
      cycleCooldownMs: LIVE_SILENCE_COOLDOWN_MS,
      maxCheckInsPerCall: LIVE_MAX_CHECKINS_PER_CALL,
      isShopperTalking: isShopperMicLive,
      room: roomName,
      generateReply: (opts) => {
        checkInTurnPending = true;
        return sessionRef?.generateReply(opts);
      },
      isSuppressed: () =>
        resultNudger.hasPending ||
        toolFiller.isRunning ||
        revealSequencer.isActive ||
        walkthrough.isActive,
      isExpress: () => callState.get().express,
      getCallState: () => callState.get(),
      log: calllog,
    });
    silenceCheckInRef = silenceCheckIn;

    const orderController = createOrderController({
      room: roomName,
      purchaseEnabled: config.purchase,
      purchaseMaxUsd: config.purchaseMaxUsd,
      page,
      stateStore: callState,
      log: calllog,
      onToolStart: (ev) => silenceCheckIn.onToolStart(ev.callId),
      onToolEnd: (ev) => silenceCheckIn.onToolEnd(ev.callId),
      onToolResult: (ev) => resultNudger.onToolResult(ev),
    });

    const purchaseReady = orderController.purchaseReady;

    const tools = createAgentTools({
      room: roomName,
      page,
      state: callState,
      // Trial: Alice may not pick a look until the shopper has spoken after the looks landed.
      pickGate: process.env.ALICE_PICK_GATE !== '0',
      // Trial: no building, bagging, try-on or swaps while Alice's own question is unanswered.
      answerGate: process.env.ALICE_ANSWER_GATE !== '0',
      onHeld: (name) => heldFollowUp.onHeld(name),
      // ALICE_RENDER_ON_PICK=0: render all three looks as soon as they land.
      renderOnPick: process.env.ALICE_RENDER_ON_PICK !== '0',
      onBudgetGate: (status) => {
        utteranceAtBudgetGate = latestUtterance;
        budgetAsk.onGate(status);
      },
      bitPicker,
      signal: toolAbort.signal,
      purchaseEnabled: config.purchase,
      purchaseMaxUsd: config.purchaseMaxUsd,
      orderController,
      revealSequencer,
      walkthrough,
      sendWorkingNote: (params) => sendInterimToolNote(activeRealtimeSession, params),
      onToolStart: (ev) => {
        if (ev.name === 'show_rack') {
          rackActive = true;
          rackFollowUp.onRackStart();
        }
        heldFollowUp.onToolStart(ev.name);
        rebagFollowUp.onToolStart(ev.name);
        stallRecovery.onResponse();
        toolsRunning.add(ev.callId);
        if (ev.name === 'show_on_me') tryOnRunning.add(ev.callId);
        preTalk.onToolStart(ev.name, ev.callId);
        silenceCheckIn.onToolStart(ev.callId);
        bagGuard?.onToolStart(ev.name);
        revealSequencer.onToolStart(ev.callId, ev.name);
      },
      onToolEnd: (ev) => {
        // Trial switch: ALICE_RACK_FIX=0 restores the old behaviour (window closes at tool end).
        if (ev.name === 'show_rack' && process.env.ALICE_RACK_FIX === '0') {
          rackActive = false;
        }
        toolsRunning.delete(ev.callId);
        tryOnRunning.delete(ev.callId);
        preTalk.onToolEnd(ev.callId);
        silenceCheckIn.onToolEnd(ev.callId);
        revealSequencer.onToolEnd(ev.callId);
      },
      onSlowToolStart: (ev) => {
        // Trial: keep CALL STATE messages back while a slow tool works (ALICE_CONTEXT_HOLD=0 disables).
        if (process.env.ALICE_CONTEXT_HOLD !== '0') appContext.hold(ev.callId || ev.name);
        toolFiller.onToolStart(ev);
      },
      onSlowToolEnd: (ev) => {
        appContext.release(ev.callId || ev.name);
        toolFiller.onToolEnd(ev.callId, ev.name);
      },
      onToolResult: (ev) => {
        toolFiller.onToolResult(ev);
        resultNudger.onToolResult(ev);
        if (ev.name === 'add_to_bag') {
          // Everything went in: if she says so before this result reaches her, it needs no second line.
          bagFilled = /^"?Added\b/.test(ev.text.trim());
          bagAlreadyTold = false;
        }
        const control = getSpeechControl(activeRealtimeSession);
        if (preTalk.onToolResult(ev.name, ev.callId, ev.text) && control) {
          if (control.isSilentSinceToolCall()) {
            calllog(roomName, 'result_delivered_early', { tool: ev.name });
            control.deliverResult({ callId: ev.callId, name: ev.name, output: ev.text });
          } else {
            // She is mid-sentence: let her finish, then hand it over with a clear request. Left to
            // itself Gemini went on about "searching the racks" for two more lines.
            control.reserveResult(ev.callId);
            waitingResults.push({ callId: ev.callId, name: ev.name, output: ev.text });
            if (!aliceSpeaking) deliverWaitingResults();
          }
        }
        rebagFollowUp.onToolResult(ev.name, ev.text);
      },
      getSnapshot: () => vision?.latest() ?? null,
      getLatestFrameJpeg: () => {
        if (callState.get().camera !== 'on') return null;
        const snap = vision?.latest();
        if (!snap?.jpeg || snap.jpeg.byteLength === 0) return null;
        return snap.jpeg;
      },
    });

    const agent = new voice.Agent({
      instructions: buildSystemPrompt({ purchaseEnabled: purchaseReady }),
      tools,
    });

    const session = new voice.AgentSession({
      llm: model,
      vad: null,
      turnHandling: {
        turnDetection: 'realtime_llm',
      },
    });
    sessionRef = session;

    const loggedUserItemIds = new Set<string>();

    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if (turnGuard && (ev.newState === 'speaking' || ev.newState === 'thinking') && (ev.oldState === 'listening' || ev.oldState === 'initializing')) {
        const decision = turnGuard.onTurnStart();
        utteranceAtTurnStart = latestUtterance;
        shopperSpokeDuringTurn = false;
        // Any turn may turn out to be a replay of her last minute, prompted or not.
        // A check-in may ask her question again on purpose.
        watchForReplay = !checkInTurnPending;
        replayMinChars = decision === 'allow' ? REPLAY_MIN_CHARS_PROMPTED : REPLAY_MIN_CHARS;
        checkInTurnPending = false;
        if (decision === 'block' && ev.oldState === 'listening' && !callState.hasOpenAliceQuestion()) {
          // Nothing prompted this turn, but she is not waiting on an answer either: it is usually
          // her next line (e.g. the rack line after her outfit read). Let it play unless the words
          // turn out to be a replay of what she just said.
          calllog(roomName, 'spontaneous_turn_allowed', {});
        } else if (decision === 'block' && ev.oldState === 'listening') {
          // Give a just-finished shopper sentence a moment to show up as a transcript first.
          const activityAtStart = shopperActivityCount;
          setTimeout(() => {
            if (shopperActivityCount !== activityAtStart) {
              calllog(roomName, 'spontaneous_turn_allowed_late', {});
              return;
            }
            calllog(roomName, 'spontaneous_turn_blocked', {});
            try {
              void session.interrupt({ force: true });
            } catch (err) {
              calllog(roomName, 'session_error', { source: 'spontaneous_guard', error: err instanceof Error ? err : new Error(String(err)) });
            }
          }, SPONTANEOUS_BLOCK_GRACE_MS);
        }
      }
      const speakingNow = ev.newState === 'speaking' || ev.newState === 'thinking';
      aliceSpeaking = ev.newState === 'speaking';
      if (!speakingNow && waitingResults.length > 0) deliverWaitingResults();
      heldFollowUp.onAgentSpeaking(speakingNow);
      rackFollowUp.onAgentSpeaking(speakingNow);
      rebagFollowUp.onAgentSpeaking(speakingNow);
      stallRecovery.onAgentSpeaking(ev.newState === 'speaking');
      reconnectGuard.onAgentSpeaking(ev.newState === 'speaking');
      appContext.setAgentState(ev.newState);
      resultNudger.onAgentStateChanged(ev.newState);
      revealSequencer.onAgentStateChanged(ev.newState);
      walkthrough.onAgentStateChanged(ev.newState);
      toolFiller.onAgentStateChanged(ev.newState);
      silenceCheckIn.onAgentStateChanged(ev.newState);
      calllog(roomName, 'agent_state', { old: ev.oldState, state: ev.newState });
      if (ev.newState === 'speaking' && shopperMicLiveAt > latencyLoggedFor && !shopperMicLive) {
        latencyLoggedFor = shopperMicLiveAt;
        calllog(roomName, 'reply_latency', { wait_ms: Date.now() - shopperMicLiveAt });
      }
    });

    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === 'speaking') noteShopperActivity();
      resultNudger.onUserStateChanged(ev.newState);
      revealSequencer.onUserStateChanged(ev.newState);
      walkthrough.onUserStateChanged(ev.newState);
      toolFiller.onUserStateChanged(ev.newState);
      silenceCheckIn.onUserStateChanged(ev.newState);
      bagGuard?.onUserStateChanged(ev.newState);
      calllog(roomName, 'user_state', { old: ev.oldState, state: ev.newState });
    });

    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      // Gemini decides turns server-side, so the room's own speaking signal can miss the shopper
      // entirely. Partial transcripts arrive while they talk: count those as activity so the
      // dead-air nudge does not fire in the middle of their sentence.
      if (ev.transcript?.trim()) noteShopperActivity(ev.itemId ?? undefined);
      if (ev.transcript?.trim()) {
        // The final words of the sentence she is already answering arrive late: not a new one.
        if (ev.itemId !== utteranceAtTurnStart) stallRecovery.onShopperText(ev.transcript);
        if (ev.itemId !== utteranceAtBudgetGate) budgetAsk.onShopperTurn();
      }
      if (!ev.isFinal && ev.transcript?.trim()) {
        silenceCheckIn.onShopperActivity();
      }
      if (ev.isFinal && ev.transcript) {
        callState.recordShopperTurn(ev.transcript, ev.itemId);
        heldFollowUp.onShopperTurn(ev.transcript);
        preTalk.onShopperSpoke();
        silenceCheckIn.onShopperActivity();
        if (isShopperClosing(ev.transcript)) silenceCheckIn.onShopperClosing();
        revealSequencer.onShopperSpoke();
        walkthrough.onShopperSpoke();
        if (ev.itemId) {
          loggedUserItemIds.add(ev.itemId);
        }
        calllog(roomName, 'user_said', { text: ev.transcript, item_id: ev.itemId });
      }
    });

    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message' && ev.item.role === 'assistant') {
        const text = ev.item.textContent ?? '';
        resultNudger.onAssistantMessage(text);
        replayDetector.onFinishedLine(text);
        preTalk.onAliceLine(text);
        if (bagFilled && !ev.item.interrupted && BAG_RESULT_TOLD_RE.test(text)) bagAlreadyTold = true;
        toolFiller.onAssistantMessage?.(text);
        if (!ev.item.interrupted && /\?["'”’)]*\s*$/.test(text) && !shopperSpokeDuringTurn) callState.recordAliceQuestion();
        if (!ev.item.interrupted) bagGuard?.onAssistantMessage(text);
        revealSequencer.onAssistantMessage(ev.item.interrupted ? undefined : text);
        silenceCheckIn.onAssistantMessage(text, { interrupted: ev.item.interrupted });
        repeatDetector.onAssistantMessage(text);
        calllog(roomName, 'alice_said', { text, interrupted: ev.item.interrupted });
      } else if (ev.item.type === 'message' && ev.item.role === 'user') {
        const text = ev.item.textContent ?? '';
        if (text.trim()) noteShopperActivity(ev.item.id ?? undefined);
        if (text.trim().length > 0) {
          callState.recordShopperTurn(text, ev.item.id);
          silenceCheckIn.onShopperActivity();
          if (isShopperClosing(text)) silenceCheckIn.onShopperClosing();
          revealSequencer.onShopperSpoke();
          walkthrough.onShopperSpoke();
          if (!ev.item.id || !loggedUserItemIds.has(ev.item.id)) {
            if (ev.item.id) {
              loggedUserItemIds.add(ev.item.id);
            }
            calllog(roomName, 'user_said', { text, item_id: ev.item.id, source: 'text' });
          }
        }
      }
    });

    session.on(voice.AgentSessionEventTypes.SpeechCreated, (ev) => {
      resultNudger.onSpeechCreated?.();
      liveTurnText = '';
      calllog(roomName, 'speech_created', {
        source: ev.source,
        user_initiated: ev.userInitiated,
      });
    });

    session.on(voice.AgentSessionEventTypes.AgentFalseInterruption, (ev) => {
      calllog(roomName, 'false_interruption', { resumed: ev.resumed });
    });

    session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev) => {
      calllog(roomName, 'metrics', { metrics: ev.metrics });
    });

    session.on(voice.AgentSessionEventTypes.Error, (ev) => {
      const inner = ev.error as { error?: unknown; type?: string; recoverable?: boolean } | undefined;
      calllog(roomName, 'session_error', {
        error: inner?.error ?? ev.error,
        type: inner?.type,
        recoverable: inner?.recoverable,
        source: ev.source?.constructor?.name,
      });
      if (inner?.type === 'realtime_model_error') reconnectGuard.onError(inner.recoverable);
    });

    let sessionStarted = false;
    let activeTavusAvatar: TavusAvatarHandle | null = null;
    let cleanupTavusWatcher: (() => void) | undefined;

    const endCallCleanup = attachEndCallCleanup({
      roomName,
      room: ctx.room,
      session,
      getShopperIdentity: () => shopperIdentity,
      isSessionStarted: () => sessionStarted,
      clearReviewState: () => orderController.invalidateReview(),
      log: calllog,
    });

    session.on(voice.AgentSessionEventTypes.Close, (ev) => {
      if (!sessionStarted) {
        return;
      }
      calllog(roomName, 'session_close', {
        reason: ev.reason,
        ...(ev.error ? { error: ev.error } : {}),
      });
      toolAbort.abort();
      resultNudger.dispose();
      bagGuard?.dispose();
      revealSequencer.dispose();
      walkthrough.dispose();
      toolFiller.dispose();
      silenceCheckIn.dispose();
      heldFollowUp.dispose();
      rackFollowUp.dispose();
      budgetAsk.dispose();
      rebagFollowUp.dispose();
      stallRecovery.dispose();
      reconnectGuard.dispose();
      cleanupTavusWatcher?.();
      void activeTavusAvatar?.shutdown().catch(() => {});
      void vision?.close().catch(() => {});
      appContext.dispose();
    });

    let cleanupCameraWatcher: (() => void) | undefined;
    let roomModeSwitcher: RoomModeSwitcher | undefined;
    let stopRoomModeWatch: (() => void) | undefined;
    ctx.addShutdownCallback(async () => {
      endCallCleanup.cleanup();
      roomModeSwitcher?.dispose();
      stopRoomModeWatch?.();
      toolAbort.abort();
      resultNudger.dispose();
      bagGuard?.dispose();
      revealSequencer.dispose();
      walkthrough.dispose();
      toolFiller.dispose();
      silenceCheckIn.dispose();
      heldFollowUp.dispose();
      rackFollowUp.dispose();
      budgetAsk.dispose();
      rebagFollowUp.dispose();
      stallRecovery.dispose();
      reconnectGuard.dispose();
      cleanupCameraWatcher?.();
      cleanupTavusWatcher?.();
      await activeTavusAvatar?.shutdown();
      await vision?.close();
      appContext.dispose();
      ctx.room.off(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
      ctx.room.off(RoomEvent.Disconnected, onRoomDisconnected);
      ctx.room.off(RoomEvent.ActiveSpeakersChanged, onActiveSpeakers);
      uninstallCrashLogging();
    });

    await ctx.connect();

    const shopper = await ctx.waitForParticipant();
    shopperIdentity = shopper.identity;
    if (
      typeof shopper.name === 'string' &&
      shopper.name.trim().length > 0 &&
      !/^shopper$/i.test(shopper.name.trim()) &&
      shopper.name.trim() !== shopper.identity
    ) {
      callState.dispatch({ type: 'set_shopper_name', name: shopper.name.trim() });
    }
    calllog(roomName, 'shopper_joined', {
      identity: shopper.identity,
      attributes: shopper.attributes,
    });

    // "Internal testing" switch on the call page: no avatar, and fake try-on images, scenes and
    // video for this call. Live voice, outfit planning and store search stay real.
    const internalTest = shopper.attributes?.[INTERNAL_TEST_ATTRIBUTE] === '1';
    setCallSimMedia(internalTest ? 'all' : 'none');
    if (internalTest) {
      calllog(roomName, 'internal_test', { avatar: 'off', media: 'simulated' });
    }

    const tavusAvatar = await startTavusAvatar({
      roomName,
      config: internalTest ? { ...config, avatar: 'none' } : config,
      session,
      room: ctx.room,
      staleCleanupPromise: staleTavusCleanup,
      log: calllog,
    });
    activeTavusAvatar = tavusAvatar;

    // The call page's Quiet / Noisy switch, if the shopper picked one, overrides the server
    // default for this call. The model's options are copied into the Gemini session at start.
    const roomVoice = voiceSettingsForRoom(config, parseShopperRoomMode(shopper.attributes?.[ROOM_MODE_ATTRIBUTE]));
    (model as unknown as { _options: { realtimeInputConfig?: Record<string, unknown> } })._options.realtimeInputConfig = {
      ...modelOptions.realtimeInputConfig,
      automaticActivityDetection: buildAutomaticActivityDetection(roomVoice.vad) as never,
    };

    await startSessionWithNoiseCancel({
      roomName,
      session,
      agent,
      room: ctx.room,
      requestedMode: roomVoice.noiseCancel,
      outputOptions: tavusAvatar.roomOutputOptions,
    });
    sessionStarted = true;
    // Trial only: ALICE_TEST_DROP_S=60 drops the Gemini session 60 s into the call, with a dead handle.
    const testDropS = Number(process.env.ALICE_TEST_DROP_S);
    if (testDropS > 0) {
      setTimeout(() => {
        const live = activeRealtimeSession as { sessionResumptionHandle?: string; markRestartNeeded?: (onError?: boolean) => void };
        calllog(roomName, 'test_drop', {});
        live.sessionResumptionHandle = 'expired-test-handle';
        live.markRestartNeeded?.(true);
      }, testDropS * 1000).unref();
    }

    cleanupTavusWatcher = tavusAvatar.attachDisconnectFallback({
      room: ctx.room,
      session,
    });

    // Fallback check in case session creation bypassed model.session.
    const liveRtSession =
      activeRealtimeSession ??
      (session as unknown as { _activity?: { realtimeLLMSession?: unknown } })._activity
        ?.realtimeLLMSession;
    if (liveRtSession && liveRtSession !== activeRealtimeSession) {
      activeRealtimeSession = liveRtSession;
      applyRealtimeSessionPatches(liveRtSession, { room: roomName, onWireEvent, onSpeechLeak, onSpeechText, shouldDropTurn, judgeSpeech });
    } else if (!liveRtSession) {
      applyRealtimeSessionPatches(undefined, { room: roomName });
    }

    calllog(roomName, 'vad_config', {
      room: roomVoice.vad.room,
      chosen_by: roomVoice.chosenBy,
      noise_cancel: roomVoice.noiseCancel,
      start: roomVoice.vad.startOfSpeechSensitivity,
      end: roomVoice.vad.endOfSpeechSensitivity,
      silence_ms: roomVoice.vad.silenceDurationMs,
      ...(roomVoice.vad.prefixPaddingMs !== undefined
        ? { prefix_ms: roomVoice.vad.prefixPaddingMs }
        : {}),
    });

    // Flipping the switch mid-call changes Gemini's listening sensitivity at the next quiet moment.
    roomModeSwitcher = createRoomModeSwitcher({
      roomName,
      initial: roomVoice.vad.room,
      getRealtimeSession: () => activeRealtimeSession as RealtimeSessionLike | undefined,
      buildDetection: buildAutomaticActivityDetection,
      log: calllog,
    });
    const switcher = roomModeSwitcher;
    const onRoomModeChanged = (changed: Record<string, string>, participant: Participant) => {
      if (participant.identity !== shopper.identity || !(ROOM_MODE_ATTRIBUTE in changed)) return;
      const next = parseShopperRoomMode(changed[ROOM_MODE_ATTRIBUTE]);
      if (next) switcher.apply(next);
    };
    ctx.room.on(RoomEvent.ParticipantAttributesChanged, onRoomModeChanged);
    stopRoomModeWatch = () => ctx.room.off(RoomEvent.ParticipantAttributesChanged, onRoomModeChanged);

    calllog(roomName, 'session_started', {
      face: tavusAvatar.startedWithFace,
      ...(tavusAvatar.startedWithFace ? { avatar_identity: tavusAvatar.avatarIdentity } : {}),
      vision: config.vision,
      model: config.modelLive,
      voice: config.geminiVoice,
    });

    const watcher = attachCameraStatusWatcher({
      roomName,
      room: ctx.room,
      shopper,
      appContext,
      onStatusChange: (status) => {
        vision?.setCameraStatus(status);
        callState.dispatch({ type: 'set_camera', camera: status });
      },
    });
    cleanupCameraWatcher = watcher.cleanup;
    vision?.attach(ctx.room, shopper);

    callState.pushSummary();
    appContext.flushNow();

    session.generateReply({
      instructions: GREETING_INSTRUCTIONS,
    });
  },
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  // Production: keep the outfit library's store stock fresh (every 3 days by default). Runs in the
  // worker's main process before call processes start, so they inherit the working-copy path.
  startLibraryRefreshSchedule();
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: config.agentName,
    }),
  );
}
