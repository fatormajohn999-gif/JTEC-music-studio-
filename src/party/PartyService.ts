import { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { partyAudioEngine } from './PartyAudioEngine';
import { MediaSessionManager } from '../services/mediaSession';
import { PersistentSettingsService } from '../services/persistentSettings';
import {
  getPartySupabaseClient,
  isPartySupabaseConfigured,
  getPartySupabaseConfigStatus,
  getPartySupabaseMaskedHost,
} from './backend/supabaseClient';
import { AppLogger, sanitizeLogText } from '../services/appLogger';
import {
  PartyRole,
  PartyMember,
  PartyMemberStatus,
  PartyTrack,
  PartyPlaybackStatus,
  PartyState,
  PartyListener,
  HostDiagnostic,
  PartyBroadcastPayload,
  PartyBroadcastInput,
  FloatingReaction,
  ChatMessage,
  SyncLogEntry,
  CreateRoomOptions,
  PartyHostPreferences,
} from './types';
import { validatePartyHostPreferences } from './partyPreferences';
import { isShareablePartyAudioUrl } from './utils/audioValidation';
import { MockPartyBackend, DEMO_BOT_TRACKS } from './MockPartyBackend';

export type PartyRealtimeStatus =
  | 'IDLE'
  | 'CONNECTING'
  | 'SUBSCRIBED'
  | 'CHANNEL_ERROR'
  | 'TIMED_OUT'
  | 'CLOSED';

export interface PartyServiceDiagnostics {
  roomCode: string | null;
  role: PartyRole;
  isBotDemoRoom: boolean;
  isConnected: boolean;
  isReconnecting: boolean;
  connectionStatus: PartyRealtimeStatus;
  maskedHost: string;
  isConfigured: boolean;
  configError: string | null;
  reconnectAttempts: number;
  currentLatencyMs: number;
  currentDriftMs: number;
  realParticipantsCount: number;
  simulatedBotsCount: number;
  lastConnectionAttemptAt: number | null;
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  lastSuccessfulBroadcastAt: number | null;
  lastSuccessfulBroadcastType: string | null;
  lastFailedBroadcastAt: number | null;
  lastFailedBroadcastError: string | null;
  lastPresenceError: string | null;
  lastErrorMessage: string | null;
  lastErrorAt: number | null;
}

const CHANNEL_CONNECT_TIMEOUT_MS = 12000;
const MAX_RECONNECT_ATTEMPTS = 5;

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_MEMBERS = 8;
const CLOCK_SAMPLES_MAX = 7;
const PING_INTERVAL_MS = 10000;
const STATE_BROADCAST_INTERVAL_MS = 2000;
const READY_TIMEOUT_MS = 10000;
const HOST_HEARTBEAT_TIMEOUT_MS = 60000;
const REACTION_COOLDOWN_MS = 500;

export function generateRoomCode(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (byte) => ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length]).join('');
  return `JT${suffix}`;
}

export const triggerHapticFeedback = (): void => {
  try {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate(15);
    }
  } catch {
    // Ignore devices that don't support vibration
  }
};

interface PresencePayload {
  id: string;
  partyId?: string;
  accountId?: string;
  username?: string;
  nickname: string;
  avatar?: string;
  avatarUrl?: string | null;
  tag?: string;
  isHost: boolean;
  status: PartyMemberStatus;
  joinedAt: number;
}

class PartyServiceClass {
  private client: SupabaseClient | null = null;
  private channel: RealtimeChannel | null = null;
  private isBotDemoRoom = false;

  private selfTag = this.getOrCreateTag();
  private selfAvatar = this.getAvatarColor(PersistentSettingsService.getPartyNicknameSync());
  private lastReactionTimeMs = 0;

  // Sync engine deduplication & command tracking
  private lastSeenSeqBySender: Map<string, number> = new Map();
  private lastProcessedLoadCommandId: string | null = null;
  private lastProcessedStartCommandId: string | null = null;
  private lastProcessedSeekCommandId: string | null = null;
  private currentCommandId: string = '';
  private lastGuestSeekPerfMs: number = 0;
  private lastReachedPositionMs: number = 0;

  private state: PartyState = {
    roomCode: null,
    role: 'guest',
    selfId: this.getOrCreateSelfId(),
    partyId: '',
    nickname: PersistentSettingsService.getPartyNicknameSync(),
    avatar: this.selfAvatar,
    avatarUrl: null,
    tag: this.selfTag,
    isLocked: false,
    members: [],
    currentTrack: null,
    playbackStatus: 'idle',
    countdownNumber: null,
    isConnected: false,
    isReconnecting: false,
    errorMessage: null,
    targetStartTime: null,
    diagnostics: [],
    // Vote-to-skip
    skipVotes: [],
    autoSkipEnabled: false,
    // Queue list & history
    queue: [],
    history: [],
    allowGuestQueue: false,
    chatMessages: [],
    // Reactions
    activeReactions: [],
    isReactionsMuted: false,
    // Sync logs
    syncLogs: [],
  };

  private listeners: Set<PartyListener> = new Set();

  // Members tracking
  private realPresenceMembers: PartyMember[] = [];
  private botMembers: PartyMember[] = [];
  private botDiagnostics: HostDiagnostic[] = [];

  // Clock sync
  private clockOffsetSamples: number[] = [];
  private medianOffsetMs = 0;
  private currentLatencyMs = 0;
  private currentDriftMs = 0;

  // Timers
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private stateBroadcastTimer: ReturnType<typeof setInterval> | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private readyCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;

  // Heartbeat & Sequence
  private lastHostSeenMs = Date.now();
  private hostHeartbeatChecker: ReturnType<typeof setInterval> | null = null;
  private broadcastSeq = 0;

  // Realtime diagnostics & connection lifecycle tracking
  private roomChannelStatus: PartyRealtimeStatus = 'IDLE';
  private isIntentionalDisconnect = false;
  private roomSessionEpoch = 0;
  private lastMediaSessionSignature = '';
  private totalReconnectAttempts = 0;
  private lastConnectionAttemptAt: number | null = null;
  private lastConnectedAt: number | null = null;
  private lastDisconnectedAt: number | null = null;
  private lastSuccessfulBroadcastAt: number | null = null;
  private lastSuccessfulBroadcastType: string | null = null;
  private lastFailedBroadcastAt: number | null = null;
  private lastFailedBroadcastError: string | null = null;
  private lastPresenceError: string | null = null;
  private lastDiagnosticErrorMessage: string | null = null;
  private lastDiagnosticErrorAt: number | null = null;

  // Track playback handlers attached by usePartyPlayer
  private playerHandlers: {
    loadTrack?: (track: PartyTrack) => Promise<boolean>;
    play?: () => Promise<void>;
    pause?: () => void;
    seek?: (positionSeconds: number) => void;
    stopAndUnload?: () => void;
    getCurrentPositionSeconds?: () => number;
  } = {};


  constructor() {
    // Listen for window visibility changes to trigger re-sync when returning to foreground
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && this.state.roomCode) {
          this.handleForegroundReturn();
        }
      });
    }

    // Register with MockPartyBackend
    MockPartyBackend.registerCallbacks(
      (msg) => {
        if (!this.state.roomCode || !this.isBotDemoRoom) return;
        this.handleBroadcastMessage(msg);
      },
      (bots, diags) => {
        if (!this.state.roomCode || !this.isBotDemoRoom) return;
        this.botMembers = bots;
        this.botDiagnostics = diags;
        this.updateMergedMembers();
      }
    );
  }

  private getOrCreateSelfId(): string {
    const key = 'jtec_party_session_self_id';
    try {
      let id = sessionStorage.getItem(key);
      if (!id) {
        const rand = new Uint8Array(8);
        crypto.getRandomValues(rand);
        id = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
        sessionStorage.setItem(key, id);
      }
      return id;
    } catch {
      return 'user_' + Math.random().toString(36).substring(2, 10);
    }
  }

  private getOrCreateTag(): string {
    const key = 'jtec_party_self_tag';
    try {
      let tag = localStorage.getItem(key);
      if (!tag) {
        tag = '#' + Math.floor(1000 + Math.random() * 9000).toString();
        localStorage.setItem(key, tag);
      }
      return tag;
    } catch {
      return '#2048';
    }
  }

  private getAvatarColor(name: string): string {
    const colors = ['#06b6d4', '#8b5cf6', '#ec4899', '#10b981', '#f59e0b', '#3b82f6'];
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }
    return colors[Math.abs(hash) % colors.length];
  }

  public getState(): PartyState {
    return {
      ...this.state,
      members: [...this.state.members],
      diagnostics: [...this.state.diagnostics],
      skipVotes: [...this.state.skipVotes],
      queue: [...this.state.queue],
      history: [...this.state.history],
      chatMessages: [...this.state.chatMessages],
      activeReactions: [...this.state.activeReactions],
    };
  }

  public getDiagnostics(): PartyServiceDiagnostics {
    const cfg = getPartySupabaseConfigStatus();
    const realParticipantsCount = this.state.roomCode
      ? this.state.members.filter((m) => !m.id.startsWith('bot_')).length
      : 0;
    const simulatedBotsCount = this.state.roomCode
      ? this.state.members.filter((m) => m.id.startsWith('bot_')).length
      : 0;

    return {
      roomCode: this.state.roomCode,
      role: this.state.role,
      isBotDemoRoom: this.isBotDemoRoom,
      isConnected: this.state.isConnected,
      isReconnecting: this.state.isReconnecting,
      connectionStatus: this.roomChannelStatus,
      maskedHost: getPartySupabaseMaskedHost(),
      isConfigured: cfg.isConfigured,
      configError: cfg.reason,
      reconnectAttempts: this.totalReconnectAttempts,
      currentLatencyMs: this.currentLatencyMs,
      currentDriftMs: this.currentDriftMs,
      realParticipantsCount,
      simulatedBotsCount,
      lastConnectionAttemptAt: this.lastConnectionAttemptAt,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      lastSuccessfulBroadcastAt: this.lastSuccessfulBroadcastAt,
      lastSuccessfulBroadcastType: this.lastSuccessfulBroadcastType,
      lastFailedBroadcastAt: this.lastFailedBroadcastAt,
      lastFailedBroadcastError: this.lastFailedBroadcastError,
      lastPresenceError: this.lastPresenceError,
      lastErrorMessage: this.lastDiagnosticErrorMessage || this.state.errorMessage,
      lastErrorAt: this.lastDiagnosticErrorAt,
    };
  }

  private recordDiagnosticError(message: string, event = 'party_error', details?: Record<string, unknown>): void {
    const clean = sanitizeLogText(message) || 'Unknown Party error';
    this.lastDiagnosticErrorMessage = clean;
    this.lastDiagnosticErrorAt = Date.now();
    AppLogger.error('JTECParty', event, clean, {
      roomCode: this.state.roomCode,
      role: this.state.role,
      connectionStatus: this.roomChannelStatus,
      ...details,
    }, 'jtec_party');
  }

  public subscribe(listener: PartyListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(): void {
    const copy = this.getState();
    this.updateMediaSessionMetadata();
    this.listeners.forEach((listener) => {
      try {
        listener(copy);
      } catch (err) {
        console.warn('[PartyService] Listener error:', err);
      }
    });
  }

  private updateMediaSessionMetadata(): void {
    if (this.state.roomCode && this.state.currentTrack) {
      const sig = `${this.state.roomCode}:${this.state.currentTrack.id}:${this.state.playbackStatus}:${this.state.members.length}`;
      if (sig === this.lastMediaSessionSignature) return;
      this.lastMediaSessionSignature = sig;

      MediaSessionManager.publishPartyNowPlaying({
        roomCode: this.state.roomCode,
        track: this.state.currentTrack,
        playing: this.state.playbackStatus === 'playing',
        position: partyAudioEngine.currentTime || 0,
        duration: partyAudioEngine.duration || this.state.currentTrack.duration || 0,
        memberCount: this.state.members.length,
      }).catch(() => {});
    } else if (this.lastMediaSessionSignature) {
      this.lastMediaSessionSignature = '';
      MediaSessionManager.clearPartyMediaSession().catch(() => {});
    }
  }

  public registerPlayerHandlers(handlers: {
    loadTrack?: (track: PartyTrack) => Promise<boolean>;
    play?: () => Promise<void>;
    pause?: () => void;
    seek?: (positionSeconds: number) => void;
    stopAndUnload?: () => void;
    getCurrentPositionSeconds?: () => number;
  }): () => void {
    this.playerHandlers = { ...this.playerHandlers, ...handlers };
    return () => {
      this.playerHandlers = {};
    };
  }

  public addSyncLog(
    type: SyncLogEntry['type'],
    summary: string,
    details?: Record<string, any>
  ): void {
    const entry: SyncLogEntry = {
      id: 'log_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      timestamp: Date.now(),
      type,
      summary,
      details,
    };
    this.state.syncLogs = [entry, ...this.state.syncLogs].slice(0, 30);
    // Emit state so UI sync log views update
    this.emitState();
  }

  private broadcastMessage(payload: PartyBroadcastInput): void {
    const fullPayload = {
      ...payload,
      senderId: payload.senderId || this.state.selfId,
      seq: payload.seq || ++this.broadcastSeq,
    } as PartyBroadcastPayload;
    this.sendBroadcast(fullPayload);
  }

  public setNickname(name: string): void {
    const clean = (name || '').trim().slice(0, 20) || 'Guest';
    this.state.nickname = clean;
    this.state.avatar = this.getAvatarColor(clean);
    PersistentSettingsService.savePartyNickname(clean);
    this.emitState();

    if (this.channel && this.state.isConnected) {
      this.channel
        .track({
          id: this.state.selfId,
          partyId: this.state.partyId || '',
          accountId: this.state.partyId || '',
          username: clean,
          nickname: clean,
          avatar: this.state.avatar,
          avatarUrl: this.state.avatarUrl || null,
          tag: this.state.tag,
          isHost: this.state.role === 'host',
          status: this.state.playbackStatus,
          joinedAt: Date.now(),
        })
        .then((res) => {
          if (res !== 'ok') {
            this.lastPresenceError = `Presence update returned "${String(res)}"`;
            AppLogger.warning('JTECParty', 'party_presence_track_failed', this.lastPresenceError, { status: res }, 'jtec_party');
          }
        })
        .catch((err) => {
          this.lastPresenceError = sanitizeLogText(err);
          console.warn('[PartyService] track update failed:', err);
          AppLogger.warning('JTECParty', 'party_presence_track_exception', this.lastPresenceError, undefined, 'jtec_party');
        });
    }
  }

  public setProfile(profile: { username: string; id?: string; avatarUrl?: string | null; tag?: string }): void {
    const clean = (profile.username || '').trim().slice(0, 20) || 'Guest';
    this.state.nickname = clean;
    this.state.partyId = profile.id || '';
    this.state.avatarUrl = profile.avatarUrl || null;
    this.state.tag = profile.tag || '';
    this.state.avatar = profile.avatarUrl || this.getAvatarColor(clean);
    PersistentSettingsService.savePartyNickname(clean);
    this.emitState();

    if (this.channel && this.state.isConnected) {
      this.channel
        .track({
          id: this.state.selfId,
          partyId: this.state.partyId || '',
          accountId: this.state.partyId || '',
          username: clean,
          nickname: clean,
          avatar: this.state.avatar,
          avatarUrl: this.state.avatarUrl || null,
          tag: this.state.tag,
          isHost: this.state.role === 'host',
          status: this.state.playbackStatus,
          joinedAt: Date.now(),
        })
        .then((res) => {
          if (res !== 'ok') {
            this.lastPresenceError = `Presence update returned "${String(res)}"`;
            AppLogger.warning('JTECParty', 'party_presence_track_failed', this.lastPresenceError, { status: res }, 'jtec_party');
          }
        })
        .catch((err) => {
          this.lastPresenceError = sanitizeLogText(err);
          console.warn('[PartyService] track update failed:', err);
          AppLogger.warning('JTECParty', 'party_presence_track_exception', this.lastPresenceError, undefined, 'jtec_party');
        });
    }
  }

  // =========================================================================
  // EMOJI REACTIONS (Requirement 1)
  // =========================================================================
  public sendReaction(emoji: string): boolean {
    const now = Date.now();
    if (now - this.lastReactionTimeMs < REACTION_COOLDOWN_MS) {
      return false; // Rate limit 500ms
    }
    this.lastReactionTimeMs = now;
    triggerHapticFeedback();

    const reactionId = 'rx_' + Math.random().toString(36).slice(2, 9);
    const reaction: FloatingReaction = {
      id: reactionId,
      emoji,
      senderId: this.state.selfId,
      senderName: this.state.nickname,
      senderAvatar: this.state.avatar,
      senderTag: this.state.tag,
      timestamp: now,
      xOffsetPercent: 12 + Math.random() * 76,
    };

    if (!this.state.isReactionsMuted) {
      this.addFloatingReaction(reaction);
    }

    this.broadcastMessage({
      type: 'reaction',
      id: reactionId,
      emoji,
      memberId: this.state.selfId,
      nickname: this.state.nickname,
      avatar: this.state.avatar,
      tag: this.state.tag,
      timestamp: now,
    });

    return true;
  }

  public toggleMuteReactions(): void {
    this.state.isReactionsMuted = !this.state.isReactionsMuted;
    if (this.state.isReactionsMuted) {
      this.state.activeReactions = [];
    }
    triggerHapticFeedback();
    this.emitState();
  }

  public async sendChatMessage(text: string): Promise<{ ok: boolean; error?: string }> {
    const clean = (text || '').trim().slice(0, 400);
    if (!clean) {
      return { ok: false, error: 'Message cannot be empty.' };
    }
    if (!this.state.roomCode) {
      return { ok: false, error: 'Join a party room before sending messages.' };
    }
    if (!this.isBotDemoRoom && (!this.channel || !this.state.isConnected)) {
      return { ok: false, error: 'Room chat is disconnected. Wait for realtime sync to reconnect.' };
    }

    triggerHapticFeedback();
    const msgId = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const chatMsg: ChatMessage = {
      id: msgId,
      senderId: this.state.selfId,
      senderName: this.state.nickname,
      senderAvatar: this.state.avatarUrl || this.state.avatar,
      text: clean,
      timestamp: Date.now(),
    };

    const delivery = await this.broadcastMessageWithResult({
      type: 'chat_msg',
      id: chatMsg.id,
      senderId: this.state.selfId,
      senderName: this.state.nickname,
      senderAvatar: chatMsg.senderAvatar,
      text: clean,
      timestamp: chatMsg.timestamp,
    });

    if (!delivery.ok) {
      return delivery;
    }

    if (!this.state.chatMessages.some((m) => m.id === chatMsg.id)) {
      this.state.chatMessages = [...this.state.chatMessages, chatMsg].slice(-100);
      this.emitState();
    }
    return { ok: true };
  }

  public async sendChatReaction(messageId: string, emoji: string): Promise<{ ok: boolean; error?: string }> {
    if (!messageId || !emoji || !this.state.roomCode) {
      return { ok: false, error: 'Unable to send reaction right now.' };
    }
    if (!this.isBotDemoRoom && (!this.channel || !this.state.isConnected)) {
      return { ok: false, error: 'Room chat is disconnected.' };
    }
    triggerHapticFeedback();
    this.applyChatReaction(messageId, emoji, this.state.selfId);
    return this.broadcastMessageWithResult({
      type: 'chat_reaction',
      messageId,
      emoji,
      memberId: this.state.selfId,
    });
  }

  private applyChatReaction(messageId: string, emoji: string, memberId: string): void {
    let changed = false;
    this.state.chatMessages = this.state.chatMessages.map((msg) => {
      if (msg.id !== messageId) return msg;
      changed = true;
      const prevReactions = msg.reactions ? { ...msg.reactions } : {};
      const users = prevReactions[emoji] ? [...prevReactions[emoji]] : [];
      if (users.includes(memberId)) {
        const filtered = users.filter((id) => id !== memberId);
        if (filtered.length === 0) {
          delete prevReactions[emoji];
        } else {
          prevReactions[emoji] = filtered;
        }
      } else {
        prevReactions[emoji] = [...users, memberId];
      }
      return {
        ...msg,
        reactions: prevReactions,
      };
    });
    if (changed) {
      this.emitState();
    }
  }

  private addFloatingReaction(reaction: FloatingReaction): void {
    if (this.state.isReactionsMuted) return;

    this.state.activeReactions = [...this.state.activeReactions, reaction];
    this.emitState();

    // Auto-prune reaction after 2.5 seconds
    setTimeout(() => {
      this.state.activeReactions = this.state.activeReactions.filter((r) => r.id !== reaction.id);
      this.emitState();
    }, 2500);
  }

  // =========================================================================
  // VOTE TO SKIP (Requirement 2)
  // =========================================================================
  public voteToSkip(): void {
    if (this.state.skipVotes.includes(this.state.selfId)) return;
    triggerHapticFeedback();

    const updatedVotes = [...this.state.skipVotes, this.state.selfId];
    this.state.skipVotes = updatedVotes;
    this.emitState();

    this.broadcastMessage({
      type: 'vote_skip',
      memberId: this.state.selfId,
    });

    // If host voted or guest voted, host checks auto-skip
    if (this.state.role === 'host') {
      this.checkAutoSkipCondition();
    }
  }

  public hostSetAutoSkip(enabled: boolean): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();
    this.state.autoSkipEnabled = enabled;
    this.emitState();

    this.broadcastMessage({
      type: 'set_auto_skip',
      enabled,
    });

    if (enabled) {
      this.checkAutoSkipCondition();
    }
  }

  private checkAutoSkipCondition(): void {
    if (this.state.role !== 'host' || !this.state.autoSkipEnabled) return;
    const totalMembers = Math.max(1, this.state.members.length);
    const votesCount = this.state.skipVotes.length;

    // Trigger auto-skip when more than half have voted
    if (votesCount > Math.floor(totalMembers / 2)) {
      console.info('[PartyService] Auto-skip triggered: majority voted to skip');
      this.hostSkipTrack();
    }
  }

  private stampTrackAddedBy(track: PartyTrack): PartyTrack {
    if (track.addedBy) return track;
    return {
      ...track,
      addedBy: {
        id: this.state.selfId,
        name: this.state.nickname,
        avatarUrl: this.state.avatarUrl || null,
        avatar: this.state.avatar,
      },
    };
  }

  public hostNextTrack(isAutoAdvance = false): boolean {
    if (this.state.role !== 'host') return false;
    if (!isAutoAdvance) {
      triggerHapticFeedback();
    }

    // Reset votes for new track
    this.state.skipVotes = [];

    if (this.state.queue.length > 0) {
      const nextTrack = this.state.queue.shift() || null;
      this.broadcastMessage({
        type: 'queue_update',
        queue: this.state.queue,
      });
      if (nextTrack) {
        this.hostSelectTrack(nextTrack);
        return true;
      }
    }

    if (this.isBotDemoRoom) {
      const nextTrack = DEMO_BOT_TRACKS[1];
      if (nextTrack) {
        this.hostSelectTrack(nextTrack);
        return true;
      }
    }

    if (isAutoAdvance) {
      this.state.playbackStatus = 'paused';
      if (this.playerHandlers.pause) {
        this.playerHandlers.pause();
      }
      this.emitState();
      this.broadcastCurrentHostState();
    }

    return false;
  }

  public hostPreviousTrack(): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();

    const posSec = this.playerHandlers.getCurrentPositionSeconds
      ? this.playerHandlers.getCurrentPositionSeconds()
      : partyAudioEngine.currentTime;

    if (posSec > 3 || this.state.history.length === 0) {
      this.hostSeek(0);
      return;
    }

    const updatedHistory = [...this.state.history];
    const prevTrack = updatedHistory.pop();
    if (!prevTrack) {
      this.hostSeek(0);
      return;
    }

    if (this.state.currentTrack) {
      this.state.queue = [this.state.currentTrack, ...this.state.queue];
      this.broadcastMessage({
        type: 'queue_update',
        queue: this.state.queue,
      });
    }

    this.state.history = updatedHistory;
    this.broadcastMessage({
      type: 'history_update',
      history: this.state.history,
    });

    this.hostSelectTrack(prevTrack, { skipHistoryPush: true });
  }

  public hostSkipTrack(): void {
    this.hostNextTrack(false);
  }

  // =========================================================================
  // QUEUE LIST FOR HOST & ROOM (Requirement 6 & 7)
  // =========================================================================
  public hostSetGuestQueueAllowed(enabled: boolean): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();
    this.state.allowGuestQueue = enabled;
    this.emitState();

    this.broadcastMessage({
      type: 'set_guest_queue_permission',
      enabled,
    });
  }

  public addTracksToQueue(tracks: PartyTrack[]): { addedCount: number; rejectedCount: number; error?: string } {
    if (!Array.isArray(tracks) || tracks.length === 0) {
      return { addedCount: 0, rejectedCount: 0 };
    }

    if (this.state.role !== 'host' && !this.state.allowGuestQueue) {
      const error = 'Only the host can add songs to the queue right now.';
      this.state.errorMessage = error;
      this.emitState();
      return { addedCount: 0, rejectedCount: tracks.length, error };
    }

    const shareable = tracks.filter((t) => Boolean(t && isShareablePartyAudioUrl(t.audioUrl)));
    const rejectedCount = tracks.length - shareable.length;
    const stamped = shareable.map((t) => this.stampTrackAddedBy(t));

    if (stamped.length === 0) {
      const error = 'Selected local or unverified files cannot be shared in a Party room. Choose JTEC Cloud or Online tracks.';
      this.state.errorMessage = error;
      this.emitState();
      return { addedCount: 0, rejectedCount, error };
    }

    triggerHapticFeedback();

    if (this.state.role === 'host') {
      if (!this.state.currentTrack) {
        const [first, ...rest] = stamped;
        if (rest.length > 0) {
          this.state.queue = [...this.state.queue, ...rest];
          this.broadcastMessage({
            type: 'queue_update',
            queue: this.state.queue,
          });
        }
        this.hostSelectTrack(first).catch((err) => {
          this.state.errorMessage = err instanceof Error ? err.message : 'Unable to load selected song.';
          this.emitState();
        });
      } else {
        this.state.queue = [...this.state.queue, ...stamped];
        this.emitState();
        this.broadcastMessage({
          type: 'queue_update',
          queue: this.state.queue,
        });
      }
      return { addedCount: stamped.length, rejectedCount };
    }

    this.broadcastMessage({
      type: 'guest_add_queue',
      tracks: stamped,
    });
    return { addedCount: stamped.length, rejectedCount };
  }

  public hostAddToQueue(track: PartyTrack): void {
    if (this.state.role !== 'host') return;
    if (!isShareablePartyAudioUrl(track?.audioUrl)) {
      this.state.errorMessage = 'Cannot queue a local or non-HTTPS audio path.';
      this.emitState();
      return;
    }
    const stamped = this.stampTrackAddedBy(track);
    triggerHapticFeedback();
    this.state.queue = [...this.state.queue, stamped];
    this.emitState();

    this.broadcastMessage({
      type: 'queue_update',
      queue: this.state.queue,
    });
  }

  public hostPlayTrackFromQueue(index: number): void {
    if (this.state.role !== 'host') return;
    if (index < 0 || index >= this.state.queue.length) return;
    triggerHapticFeedback();
    const updated = [...this.state.queue];
    const [selected] = updated.splice(index, 1);
    this.state.queue = updated;
    this.emitState();

    this.broadcastMessage({
      type: 'queue_update',
      queue: this.state.queue,
    });

    if (selected) {
      this.hostSelectTrack(selected);
    }
  }

  public hostRemoveFromQueue(index: number): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();
    this.state.queue = this.state.queue.filter((_, i) => i !== index);
    this.emitState();

    this.broadcastMessage({
      type: 'queue_update',
      queue: this.state.queue,
    });
  }

  public hostReorderQueue(fromIndex: number, toIndex: number): void {
    if (this.state.role !== 'host') return;
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= this.state.queue.length || toIndex >= this.state.queue.length) return;

    triggerHapticFeedback();
    const updated = [...this.state.queue];
    const [moved] = updated.splice(fromIndex, 1);
    updated.splice(toIndex, 0, moved);
    this.state.queue = updated;
    this.emitState();

    this.broadcastMessage({
      type: 'queue_update',
      queue: this.state.queue,
    });
  }

  /**
   * Toggle room lock (close / open to new members)
   */
  public toggleRoomLock(): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();
    const newLock = !this.state.isLocked;
    this.state.isLocked = newLock;
    this.broadcastMessage({
      type: 'room_lock',
      isLocked: newLock,
    });
    this.emitState();
  }

  /**
   * Host removes / kicks a member
   */
  public kickMember(memberId: string): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();

    if (memberId.startsWith('bot_')) {
      this.botMembers = this.botMembers.filter((b) => b.id !== memberId);
      this.botDiagnostics = this.botDiagnostics.filter((d) => d.memberId !== memberId);
      this.state.skipVotes = this.state.skipVotes.filter((id) => id !== memberId);
      this.updateMergedMembers();
      return;
    }

    this.broadcastMessage({
      type: 'kick_member',
      targetId: memberId,
      reason: 'You were removed from the room by the host.',
    });

    this.realPresenceMembers = this.realPresenceMembers.filter((m) => m.id !== memberId);
    this.state.diagnostics = this.state.diagnostics.filter((d) => d.memberId !== memberId);
    this.state.skipVotes = this.state.skipVotes.filter((id) => id !== memberId);
    this.updateMergedMembers();
  }

  /**
   * Create a new room as Host with optional pre-configured room settings
   */
  public async createRoom(options?: CreateRoomOptions): Promise<string> {
    const validated = validatePartyHostPreferences(options);
    const code = generateRoomCode();
    await this.initRoom(code, 'host', validated);
    return code;
  }

  /**
   * Join an existing room as Guest
   */
  public async joinRoom(roomCode: string): Promise<void> {
    const cleanCode = (roomCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (cleanCode.length !== 6) {
      throw new Error('Room code must be 6 letters or numbers.');
    }
    if (cleanCode === 'BOT999') {
      await this.startBotDemoRoom();
      return;
    }
    await this.initRoom(cleanCode, 'guest');
  }

  /**
   * Start Demo Room hosted by a simulated bot ("DJ Nova")
   */
  public async startBotDemoRoom(): Promise<void> {
    await this.leaveRoom(false);

    this.isBotDemoRoom = true;
    this.state.roomCode = 'BOT999';
    this.state.role = 'guest';
    this.state.errorMessage = null;
    this.state.isConnected = true;
    this.state.isReconnecting = false;
    this.state.playbackStatus = 'idle';
    this.state.currentTrack = null;
    this.state.countdownNumber = null;
    this.state.isLocked = false;
    this.state.autoSkipEnabled = false;
    this.state.skipVotes = [];
    this.state.queue = [];
    this.state.history = [];
    this.state.allowGuestQueue = false;
    this.state.chatMessages = [];
    this.state.activeReactions = [];
    this.clockOffsetSamples = [];
    this.medianOffsetMs = 0;
    this.lastHostSeenMs = Date.now();
    this.broadcastSeq = 0;

    partyAudioEngine.stopAndUnload();
    partyAudioEngine.setDriftSpeed(1.0);

    const { hostMember } = MockPartyBackend.startBotHostRoom(this.state.nickname, (msg) => {
      this.handleBroadcastMessage(msg);
    });

    this.realPresenceMembers = [
      hostMember,
      {
        id: this.state.selfId,
        nickname: this.state.nickname,
        avatar: this.state.avatar,
        tag: this.state.tag,
        isHost: false,
        status: 'idle',
        lastSeen: Date.now(),
      },
    ];
    this.updateMergedMembers();
    this.startPingTimer();
    this.startHostHeartbeatChecker();
  }

  private resolvePartyClient(): { client: SupabaseClient; maskedHost: string } {
    // STRICT ISOLATION: Only use the dedicated JTEC Party Supabase client (VITE_PARTY_SUPABASE_URL/ANON_KEY).
    // Never fall back to the JTEC Music main Supabase client.
    const cfg = getPartySupabaseConfigStatus();
    if (!isPartySupabaseConfigured() || !cfg.isConfigured) {
      const msg = cfg.reason || 'JTEC Party Supabase is not configured on this build.';
      this.roomChannelStatus = 'CHANNEL_ERROR';
      this.state.isConnected = false;
      this.state.isReconnecting = false;
      this.state.errorMessage = 'JTEC Party is not configured. Contact support or check environment settings.';
      this.recordDiagnosticError(msg, 'party_unconfigured', { maskedHost: cfg.maskedHost });
      this.emitState();
      throw new Error(this.state.errorMessage);
    }

    const client = getPartySupabaseClient();
    if (!client) {
      const msg = 'Failed to initialize dedicated JTEC Party Supabase client.';
      this.roomChannelStatus = 'CHANNEL_ERROR';
      this.state.isConnected = false;
      this.state.isReconnecting = false;
      this.state.errorMessage = 'JTEC Party connection unavailable right now.';
      this.recordDiagnosticError(msg, 'party_client_init_failed', { maskedHost: cfg.maskedHost });
      this.emitState();
      throw new Error(this.state.errorMessage);
    }

    return { client, maskedHost: cfg.maskedHost };
  }

  private async initRoom(code: string, role: PartyRole, hostOptions?: PartyHostPreferences): Promise<void> {
    await this.leaveRoom(false);

    const { client, maskedHost } = this.resolvePartyClient();
    this.client = client;

    const appliedHostOptions = role === 'host' ? validatePartyHostPreferences(hostOptions) : null;

    this.state.roomCode = code;
    this.state.role = role;
    this.state.isConnected = false;
    this.state.errorMessage = null;
    this.state.isLocked = appliedHostOptions ? !appliedHostOptions.allowNewMembers : false;
    this.state.skipVotes = [];
    this.state.autoSkipEnabled = appliedHostOptions ? appliedHostOptions.autoSkipEnabled : false;
    this.state.queue = [];
    this.state.history = [];
    this.state.allowGuestQueue = appliedHostOptions ? appliedHostOptions.allowGuestQueue : false;
    this.state.chatMessages = [];
    this.state.activeReactions = [];
    this.realPresenceMembers = [];
    this.botMembers = [];
    this.botDiagnostics = [];
    this.state.members = [];
    this.state.diagnostics = [];
    this.state.isReconnecting = false;
    this.state.playbackStatus = 'idle';
    this.state.currentTrack = null;
    this.state.countdownNumber = null;
    this.clockOffsetSamples = [];
    this.medianOffsetMs = 0;
    this.lastHostSeenMs = Date.now();
    this.broadcastSeq = 0;
    this.totalReconnectAttempts = 0;
    this.reconnectAttempts = 0;
    this.lastPresenceError = null;
    this.lastDiagnosticErrorMessage = null;
    this.roomChannelStatus = 'CONNECTING';

    // Reset dedicated PartyAudioEngine speed without disturbing normal audioEngine effects
    partyAudioEngine.stopAndUnload();
    partyAudioEngine.setDriftSpeed(1.0);
    this.emitState();

    AppLogger.info(
      'JTECParty',
      'party_room_connecting',
      `Connecting to room ${code} as ${role} on ${maskedHost}`,
      { roomCode: code, role, maskedHost },
      'jtec_party'
    );

    try {
      await this.connectChannel(code, role);
    } catch (err) {
      const reason = sanitizeLogText(err) || 'Failed to connect to Party Realtime channel.';
      this.state.errorMessage = reason;
      this.state.isConnected = false;
      this.state.isReconnecting = false;
      await this.leaveRoom(false, true);
      throw new Error(reason);
    }
  }

  private async connectChannel(code: string, role: PartyRole): Promise<void> {
    if (!this.client) {
      throw new Error('Dedicated JTEC Party Supabase client is missing.');
    }

    this.lastConnectionAttemptAt = Date.now();
    this.roomChannelStatus = 'CONNECTING';
    this.state.isConnected = false;
    this.isIntentionalDisconnect = false;
    this.emitState();

    const presenceKey = this.state.partyId || this.state.selfId;
    const channelName = `party:${code}`;
    const channel = this.client.channel(channelName, {
      config: {
        presence: { key: presenceKey },
        broadcast: { self: false, ack: true },
      },
    });

    const channelEpoch = this.roomSessionEpoch;
    this.channel = channel;

    // Presence listeners
    channel
      .on('presence', { event: 'sync' }, () => {
        if (channelEpoch !== this.roomSessionEpoch || this.channel !== channel || !this.state.roomCode) return;
        this.handlePresenceSync();
      })
      .on('presence', { event: 'join' }, ({ newPresences }) => {
        if (channelEpoch !== this.roomSessionEpoch || this.channel !== channel || !this.state.roomCode) return;
        this.handlePresenceJoin(newPresences as unknown as PresencePayload[]);
      })
      .on('presence', { event: 'leave' }, ({ leftPresences }) => {
        if (channelEpoch !== this.roomSessionEpoch || this.channel !== channel || !this.state.roomCode) return;
        this.handlePresenceLeave(leftPresences as unknown as PresencePayload[]);
      });

    // Broadcast listeners
    channel.on('broadcast', { event: 'party_msg' }, ({ payload }) => {
      if (channelEpoch !== this.roomSessionEpoch || this.channel !== channel || !this.state.roomCode) return;
      this.handleBroadcastMessage(payload as PartyBroadcastPayload);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        resolve();
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        reject(error);
      };

      const handshakeTimer = setTimeout(() => {
        if (channelEpoch !== this.roomSessionEpoch || this.channel !== channel) {
          finishReject(new Error('Party connection cancelled.'));
          return;
        }
        this.roomChannelStatus = 'TIMED_OUT';
        this.state.isConnected = false;
        this.lastDisconnectedAt = Date.now();
        const timeoutMsg = `Party Realtime connection timed out while joining room ${code}.`;
        this.recordDiagnosticError(timeoutMsg, 'party_connect_timeout', { roomCode: code, role });
        this.emitState();
        finishReject(new Error(timeoutMsg));
      }, CHANNEL_CONNECT_TIMEOUT_MS);

      try {
        channel.subscribe(async (status, err) => {
          // Guard against stale callbacks from replaced or left channels
          if (channelEpoch !== this.roomSessionEpoch || this.channel !== channel || !this.state.roomCode) return;

          if (status === 'SUBSCRIBED') {
            this.roomChannelStatus = 'SUBSCRIBED';
            this.state.isConnected = true;
            this.state.isReconnecting = false;
            this.state.errorMessage = null;
            this.reconnectAttempts = 0;
            this.lastConnectedAt = Date.now();
            this.lastHostSeenMs = Date.now();

            AppLogger.success(
              'JTECParty',
              'party_channel_subscribed',
              `Connected to Party room ${code} as ${role}`,
              { roomCode: code, role, maskedHost: getPartySupabaseMaskedHost() },
              'jtec_party'
            );

            // Track presence & verify return status
            try {
              const trackResult = await channel.track({
                id: this.state.selfId,
                partyId: this.state.partyId || '',
                accountId: this.state.partyId || '',
                username: this.state.nickname,
                nickname: this.state.nickname,
                avatar: this.state.avatar,
                avatarUrl: this.state.avatarUrl || null,
                tag: this.state.tag,
                isHost: role === 'host',
                status: this.state.playbackStatus,
                joinedAt: Date.now(),
              });
              if (trackResult !== 'ok') {
                this.lastPresenceError = `Presence track returned "${String(trackResult)}"`;
                AppLogger.warning(
                  'JTECParty',
                  'party_presence_track_failed',
                  this.lastPresenceError,
                  { roomCode: code, status: trackResult },
                  'jtec_party'
                );
              }
            } catch (trackErr) {
              this.lastPresenceError = sanitizeLogText(trackErr);
              AppLogger.warning(
                'JTECParty',
                'party_presence_track_exception',
                this.lastPresenceError || 'Presence track exception',
                { roomCode: code },
                'jtec_party'
              );
            }

            this.handlePresenceSync();

            if (role === 'guest') {
              this.broadcastMessage({
                type: 'hello',
                memberId: this.state.selfId,
                partyId: this.state.partyId || '',
                accountId: this.state.partyId || '',
                username: this.state.nickname,
                nickname: this.state.nickname,
                avatar: this.state.avatar,
                avatarUrl: this.state.avatarUrl || null,
                tag: this.state.tag,
              });
              this.startPingTimer();
            } else {
              this.broadcastHostRoomSettings();
              this.broadcastCurrentHostState();
              this.startHostStateBroadcastTimer();
            }

            this.startHostHeartbeatChecker();
            this.emitState();
            finishResolve();
          } else if (status === 'CHANNEL_ERROR') {
            this.roomChannelStatus = 'CHANNEL_ERROR';
            this.state.isConnected = false;
            this.lastDisconnectedAt = Date.now();
            const errMsg = err?.message
              ? `Realtime channel error: ${err.message}`
              : 'Realtime channel error while connecting to JTEC Party.';
            this.recordDiagnosticError(errMsg, 'party_channel_error', { roomCode: code, role });
            this.emitState();
            if (!settled) {
              finishReject(new Error(errMsg));
            } else if (!this.isIntentionalDisconnect) {
              this.handleConnectionDrop();
            }
          } else if (status === 'TIMED_OUT') {
            this.roomChannelStatus = 'TIMED_OUT';
            this.state.isConnected = false;
            this.lastDisconnectedAt = Date.now();
            const timeoutMsg = err?.message
              ? `Realtime timed out: ${err.message}`
              : 'Realtime connection timed out.';
            this.recordDiagnosticError(timeoutMsg, 'party_channel_timed_out', { roomCode: code, role });
            this.emitState();
            if (!settled) {
              finishReject(new Error(timeoutMsg));
            } else if (!this.isIntentionalDisconnect) {
              this.handleConnectionDrop();
            }
          } else if (status === 'CLOSED') {
            this.roomChannelStatus = 'CLOSED';
            this.state.isConnected = false;
            this.lastDisconnectedAt = Date.now();
            if (this.isIntentionalDisconnect) {
              AppLogger.info('JTECParty', 'party_channel_closed', `Left Party room ${code}`, { roomCode: code }, 'jtec_party');
              this.emitState();
              return;
            }
            const closedMsg = 'Party Realtime connection closed unexpectedly.';
            this.recordDiagnosticError(closedMsg, 'party_unexpected_disconnect', { roomCode: code, role });
            this.emitState();
            if (!settled) {
              finishReject(new Error(closedMsg));
            } else {
              this.handleConnectionDrop();
            }
          }
        });
      } catch (subErr) {
        this.roomChannelStatus = 'CHANNEL_ERROR';
        this.state.isConnected = false;
        const msg = sanitizeLogText(subErr) || 'Subscription call failed.';
        this.recordDiagnosticError(msg, 'party_subscribe_exception', { roomCode: code, role });
        this.emitState();
        finishReject(new Error(msg));
      }
    });
  }

  private handlePresenceSync(): void {
    if (!this.channel) return;
    const presenceState = this.channel.presenceState<PresencePayload>();
    const memberMap = new Map<string, PartyMember>();

    // Always include self in members list
    memberMap.set(this.state.selfId, {
      id: this.state.selfId,
      partyId: this.state.partyId || '',
      accountId: this.state.partyId || '',
      username: this.state.nickname,
      nickname: this.state.nickname,
      avatar: this.state.avatar,
      avatarUrl: this.state.avatarUrl || null,
      tag: this.state.tag,
      isHost: this.state.role === 'host',
      status: this.state.playbackStatus,
      lastSeen: Date.now(),
    });

    Object.keys(presenceState).forEach((key) => {
      const presences = presenceState[key];
      if (Array.isArray(presences) && presences.length > 0) {
        const p = presences[0];
        const existing = this.state.members.find((m) => m.id === p.id);
        memberMap.set(p.id, {
          id: p.id,
          partyId: p.partyId || existing?.partyId || '',
          accountId: p.accountId || p.partyId || existing?.accountId || '',
          username: p.username || p.nickname || 'Guest',
          nickname: p.nickname || 'Guest',
          avatar: p.avatar || this.getAvatarColor(p.nickname || 'Guest'),
          avatarUrl: p.avatarUrl || existing?.avatarUrl || null,
          tag: p.tag || '',
          isHost: Boolean(p.isHost),
          status: p.status || 'idle',
          latencyMs: existing?.latencyMs,
          clockOffsetMs: existing?.clockOffsetMs,
          driftMs: existing?.driftMs,
          lastSeen: Date.now(),
        });

        if (p.isHost) {
          this.lastHostSeenMs = Date.now();
        }
      }
    });

    this.realPresenceMembers = Array.from(memberMap.values());
    this.updateMergedMembers();

    // Load member avatars with the RPC get_profiles for the ids in the room (Requirement 5)
    if (this.client) {
      const idsToFetch = Array.from(
        new Set(
          this.realPresenceMembers
            .map((m) => m.accountId || m.id)
            .filter((id): id is string => Boolean(id) && !id.startsWith('bot_'))
        )
      );

      if (idsToFetch.length > 0) {
        Promise.resolve(this.client.rpc('get_profiles', { p_ids: idsToFetch }))
          .then((res: any) => {
            const data = res?.data;
            if (Array.isArray(data) && data.length > 0) {
              let updated = false;
              data.forEach((p: any) => {
                const match = this.realPresenceMembers.find(
                  (m) => m.accountId === p.id || m.id === p.id || m.partyId === p.party_id
                );
                if (match) {
                  if (p.avatar && match.avatarUrl !== p.avatar) {
                    match.avatarUrl = p.avatar;
                    updated = true;
                  }
                  if (p.username && match.username !== p.username) {
                    match.username = p.username;
                    match.nickname = p.username;
                    updated = true;
                  }
                }
              });
              if (updated) {
                this.updateMergedMembers();
              }
            }
          })
          .catch(() => {});
      }
    }
  }

  private updateMergedMembers(): void {
    const combinedMap = new Map<string, PartyMember>();

    this.realPresenceMembers.forEach((m) => combinedMap.set(m.id, m));
    this.botMembers.forEach((b) => combinedMap.set(b.id, b));

    const members = Array.from(combinedMap.values());

    // Check room capacity (max 8)
    if (this.state.role === 'guest' && members.length > MAX_MEMBERS) {
      this.state.errorMessage = 'Room is full (maximum 8 listeners)';
      this.emitState();
      this.leaveRoom(false);
      return;
    }

    this.state.members = members;

    // Check if host is present when role is guest
    if (this.state.role === 'guest') {
      const hasHost = members.some((m) => m.isHost);
      if (hasHost) {
        this.lastHostSeenMs = Date.now();
      }
    }

    // Merge diagnostics
    const combinedDiags = new Map<string, HostDiagnostic>();
    this.state.diagnostics.forEach((d) => combinedDiags.set(d.memberId, d));
    this.botDiagnostics.forEach((d) => combinedDiags.set(d.memberId, d));
    this.state.diagnostics = Array.from(combinedDiags.values());

    this.emitState();
  }

  private handlePresenceJoin(newPresences: PresencePayload[]): void {
    if (!Array.isArray(newPresences)) return;
    newPresences.forEach((p) => {
      if (p.isHost) {
        this.lastHostSeenMs = Date.now();
      }
    });
    this.handlePresenceSync();
  }

  private handlePresenceLeave(leftPresences: PresencePayload[]): void {
    if (!Array.isArray(leftPresences)) return;
    const hostLeft = leftPresences.some((p) => p.isHost && p.id !== this.state.selfId);
    if (hostLeft && this.state.role === 'guest') {
      this.endPartyByHost('The host ended the party.');
      return;
    }
    this.handlePresenceSync();
  }

  private broadcastMessageWithResult(payload: PartyBroadcastInput): Promise<{ ok: boolean; error?: string }> {
    const fullPayload = {
      ...payload,
      senderId: payload.senderId || this.state.selfId,
      seq: payload.seq || ++this.broadcastSeq,
    } as PartyBroadcastPayload;
    return this.sendBroadcast(fullPayload);
  }

  private async sendBroadcast(payload: PartyBroadcastPayload): Promise<{ ok: boolean; error?: string }> {
    MockPartyBackend.handleHostBroadcast(payload);

    if (this.isBotDemoRoom) return { ok: true };
    if (!this.channel || !this.state.isConnected) {
      return { ok: false, error: 'Not connected to the party room.' };
    }

    try {
      const status = await this.channel.send({
        type: 'broadcast',
        event: 'party_msg',
        payload,
      });

      if (status === 'ok') {
        this.lastSuccessfulBroadcastAt = Date.now();
        this.lastSuccessfulBroadcastType = payload.type;
        return { ok: true };
      }

      const reason = `Broadcast "${payload.type}" returned status "${String(status)}"`;
      this.lastFailedBroadcastAt = Date.now();
      this.lastFailedBroadcastError = reason;
      this.addSyncLog('info', reason, { type: payload.type, status });
      this.recordDiagnosticError(reason, 'party_broadcast_status_failed', {
        messageType: payload.type,
        sendStatus: status,
      });
      return { ok: false, error: 'Message could not be delivered right now. Please try again.' };
    } catch (err) {
      const reason = `Broadcast "${payload.type}" failed: ${sanitizeLogText(err)}`;
      this.lastFailedBroadcastAt = Date.now();
      this.lastFailedBroadcastError = reason;
      console.warn('[PartyService] Failed to send broadcast:', err);
      this.addSyncLog('info', reason, { type: payload.type });
      this.recordDiagnosticError(reason, 'party_broadcast_exception', {
        messageType: payload.type,
      });
      return { ok: false, error: 'Network error while sending message.' };
    }
  }

  private handleBroadcastMessage(msg: PartyBroadcastPayload): void {
    if (!msg || !msg.type) return;
    // Ignore stale realtime/demo messages when not actively inside a room
    if (!this.state.roomCode || this.isIntentionalDisconnect) return;

    // Requirement 2: Ignore my own messages
    if (msg.senderId && msg.senderId === this.state.selfId) {
      return;
    }

    // Drop messages targeted specifically to another member
    if (msg.targetMemberId && msg.targetMemberId !== this.state.selfId) {
      return;
    }

    // Requirement 2: Drop any message whose sequence number is older than newest already applied for that sender
    if (msg.senderId && typeof msg.seq === 'number') {
      const lastSeq = this.lastSeenSeqBySender.get(msg.senderId) ?? -1;
      if (msg.seq <= lastSeq) {
        this.addSyncLog(
          'duplicate_dropped',
          `Dropped duplicate/out-of-order ${msg.type} from ${msg.senderId.slice(0, 8)} (seq ${msg.seq} <= ${lastSeq})`,
          { type: msg.type, senderId: msg.senderId, seq: msg.seq, lastSeq }
        );
        return;
      }
      this.lastSeenSeqBySender.set(msg.senderId, msg.seq);
    }

    // Record incoming message in sync log
    this.addSyncLog(
      'msg_received',
      `Received ${msg.type} from ${msg.senderId ? msg.senderId.slice(0, 8) : 'unknown'} (seq: ${msg.seq ?? 0})`,
      { type: msg.type, senderId: msg.senderId, seq: msg.seq }
    );

    // Requirement 1: The HOST never applies incoming "state", "load", "start" or drift corrections.
    // Only guests do. The host never seeks because of any received message.
    if (this.state.role === 'host') {
      if (msg.type === 'state' || msg.type === 'load' || msg.type === 'start_countdown') {
        return;
      }
    }

    switch (msg.type) {
      case 'load': {
        if (this.state.role !== 'guest') return;
        if (!isShareablePartyAudioUrl(msg.track?.audioUrl)) {
          this.state.errorMessage = 'Blocked an unverified or local audio path from loading.';
          this.emitState();
          return;
        }

        // Requirement 4: "load" has a unique commandId. Repeated commandId is ignored (idempotent).
        if (msg.commandId && msg.commandId === this.lastProcessedLoadCommandId) {
          this.addSyncLog('duplicate_dropped', `Ignored repeated load commandId: ${msg.commandId}`);
          return;
        }
        this.lastProcessedLoadCommandId = msg.commandId;
        this.lastHostSeenMs = Date.now();
        this.lastReachedPositionMs = 0;
        this.state.currentTrack = msg.track;
        this.state.playbackStatus = 'loading';
        this.state.skipVotes = [];
        this.emitState();

        this.bufferTrackAsGuest(msg.track);
        break;
      }

      case 'member_status': {
        const member = this.state.members.find((m) => m.id === msg.memberId);
        if (member) {
          member.status = msg.status;
          this.emitState();
        }

        if (this.state.role === 'host' && this.state.playbackStatus === 'loading') {
          this.checkAutoStartReadiness();
        }
        break;
      }

      case 'start_countdown': {
        if (this.state.role !== 'guest') return;

        // Requirement 4: "start" has a unique commandId. Repeated commandId is ignored (idempotent).
        if (msg.commandId && msg.commandId === this.lastProcessedStartCommandId) {
          this.addSyncLog('duplicate_dropped', `Ignored repeated start commandId: ${msg.commandId}`);
          return;
        }
        this.lastProcessedStartCommandId = msg.commandId;
        this.lastHostSeenMs = Date.now();
        this.executeCountdown(msg.targetStartTime);
        break;
      }

      case 'state': {
        this.lastHostSeenMs = Date.now();
        if (this.state.role === 'guest') {
          this.handleHostStateUpdate(msg);
        }
        break;
      }

      case 'reaction': {
        if (!this.state.isReactionsMuted && msg.memberId !== this.state.selfId) {
          this.addFloatingReaction({
            id: msg.id || 'rx_' + Math.random().toString(36).slice(2, 9),
            emoji: msg.emoji,
            senderId: msg.memberId,
            senderName: msg.nickname,
            senderAvatar: msg.avatar,
            senderTag: msg.tag,
            timestamp: msg.timestamp || Date.now(),
            xOffsetPercent: 12 + Math.random() * 76,
          });
        }
        break;
      }

      case 'vote_skip': {
        if (!this.state.skipVotes.includes(msg.memberId)) {
          this.state.skipVotes = [...this.state.skipVotes, msg.memberId];
          this.emitState();
        }

        if (this.state.role === 'host') {
          this.checkAutoSkipCondition();
          this.broadcastMessage({
            type: 'skip_votes_update',
            skipVotes: this.state.skipVotes,
            autoSkipEnabled: this.state.autoSkipEnabled,
          });
        }
        break;
      }

      case 'skip_votes_update': {
        this.state.skipVotes = msg.skipVotes;
        this.state.autoSkipEnabled = msg.autoSkipEnabled;
        this.emitState();
        break;
      }

      case 'set_auto_skip': {
        this.state.autoSkipEnabled = msg.enabled;
        this.emitState();
        break;
      }

      case 'queue_update': {
        this.state.queue = Array.isArray(msg.queue)
          ? msg.queue.filter((t) => Boolean(t && isShareablePartyAudioUrl(t.audioUrl)))
          : [];
        this.emitState();
        break;
      }

      case 'ping': {
        if (this.state.role === 'host') {
          this.broadcastMessage({
            type: 'pong',
            forId: msg.fromId,
            t0: msg.t0,
            t_host: Date.now(),
            targetMemberId: msg.fromId,
          });
        }
        break;
      }

      case 'pong': {
        if (this.state.role === 'guest' && msg.forId === this.state.selfId) {
          this.handlePong(msg.t0, msg.t_host);
        }
        break;
      }

      case 'guest_diag': {
        if (this.state.role === 'host') {
          this.updateHostDiagnostic(msg);
        }
        break;
      }

      case 'hello': {
        if (this.state.role === 'host') {
          if (this.state.isLocked) {
            this.broadcastMessage({
              type: 'kick_member',
              targetId: msg.memberId,
              reason: 'This party room is closed to new members.',
              targetMemberId: msg.memberId,
            });
            return;
          }

          // Requirement 3: A new member joining, a "hello", a presence change or a reconnect
          // must never restart, seek or reload playback for other members.
          // The host answers a "hello" with a "state" message addressed only to that member.
          const posSec = this.playerHandlers.getCurrentPositionSeconds
            ? this.playerHandlers.getCurrentPositionSeconds()
            : partyAudioEngine.currentTime;

          this.broadcastMessage({
            type: 'state',
            track: this.state.currentTrack,
            status: this.state.playbackStatus,
            positionMs: Math.round(posSec * 1000),
            hostTimestamp: Date.now(),
            commandId: this.currentCommandId,
            isLocked: this.state.isLocked,
            autoSkipEnabled: this.state.autoSkipEnabled,
            allowGuestQueue: this.state.allowGuestQueue,
            targetMemberId: msg.memberId,
          });

          this.broadcastMessage({
            type: 'room_lock',
            isLocked: this.state.isLocked,
            targetMemberId: msg.memberId,
          });

          this.broadcastMessage({
            type: 'skip_votes_update',
            skipVotes: this.state.skipVotes,
            autoSkipEnabled: this.state.autoSkipEnabled,
            targetMemberId: msg.memberId,
          });

          this.broadcastMessage({
            type: 'queue_update',
            queue: this.state.queue,
            targetMemberId: msg.memberId,
          });

          this.broadcastMessage({
            type: 'history_update',
            history: this.state.history,
            targetMemberId: msg.memberId,
          });

          this.broadcastMessage({
            type: 'set_guest_queue_permission',
            enabled: this.state.allowGuestQueue,
            targetMemberId: msg.memberId,
          });

          if (this.state.chatMessages.length > 0) {
            this.broadcastMessage({
              type: 'chat_history_sync',
              messages: this.state.chatMessages.slice(-100),
              targetMemberId: msg.memberId,
            });
          }
        }
        break;
      }

      case 'kick_member': {
        if (msg.targetId === this.state.selfId) {
          this.endPartyByHost(msg.reason || 'You were removed from the room by the host.');
        } else {
          this.realPresenceMembers = this.realPresenceMembers.filter((m) => m.id !== msg.targetId);
          this.state.diagnostics = this.state.diagnostics.filter((d) => d.memberId !== msg.targetId);
          this.state.skipVotes = this.state.skipVotes.filter((id) => id !== msg.targetId);
          this.updateMergedMembers();
        }
        break;
      }

      case 'room_lock': {
        this.state.isLocked = msg.isLocked;
        this.emitState();
        break;
      }

      case 'close_room': {
        if (this.state.role === 'guest') {
          this.endPartyByHost(msg.reason || 'The host ended the party.');
        }
        break;
      }

      case 'chat_msg': {
        const cleanText = typeof msg.text === 'string' ? msg.text.trim().slice(0, 400) : '';
        if (!cleanText || !msg.id) break;
        if (this.state.chatMessages.some((m) => m.id === msg.id)) break;
        const chatMsg: ChatMessage = {
          id: msg.id,
          senderId: msg.senderId,
          senderName: msg.senderName || 'Listener',
          senderAvatar: msg.senderAvatar,
          text: cleanText,
          timestamp: msg.timestamp || Date.now(),
        };
        this.state.chatMessages = [...this.state.chatMessages, chatMsg].slice(-100);
        this.emitState();
        break;
      }

      case 'chat_history_sync': {
        if (!Array.isArray(msg.messages) || msg.messages.length === 0) break;
        const mergedMap = new Map<string, ChatMessage>();
        this.state.chatMessages.forEach((m) => mergedMap.set(m.id, m));
        msg.messages.forEach((m) => {
          if (m && m.id && typeof m.text === 'string' && m.text.trim() && !mergedMap.has(m.id)) {
            mergedMap.set(m.id, {
              ...m,
              text: m.text.trim().slice(0, 400),
            });
          }
        });
        this.state.chatMessages = Array.from(mergedMap.values())
          .sort((a, b) => a.timestamp - b.timestamp)
          .slice(-100);
        this.emitState();
        break;
      }

      case 'chat_reaction': {
        this.applyChatReaction(msg.messageId, msg.emoji, msg.memberId);
        break;
      }

      case 'history_update': {
        this.state.history = Array.isArray(msg.history)
          ? msg.history.filter((t) => Boolean(t && isShareablePartyAudioUrl(t.audioUrl)))
          : [];
        this.emitState();
        break;
      }

      case 'set_guest_queue_permission': {
        this.state.allowGuestQueue = msg.enabled;
        this.emitState();
        break;
      }

      case 'guest_add_queue': {
        if (this.state.role === 'host' && this.state.allowGuestQueue && Array.isArray(msg.tracks)) {
          const valid = msg.tracks.filter((t) => Boolean(t && isShareablePartyAudioUrl(t.audioUrl)));
          if (valid.length > 0) {
            if (!this.state.currentTrack) {
              const [first, ...rest] = valid;
              if (rest.length > 0) {
                this.state.queue = [...this.state.queue, ...rest];
                this.broadcastMessage({
                  type: 'queue_update',
                  queue: this.state.queue,
                });
              }
              this.hostSelectTrack(first).catch((err) => {
                this.state.errorMessage = err instanceof Error ? err.message : 'Unable to load guest track.';
                this.emitState();
              });
            } else {
              this.state.queue = [...this.state.queue, ...valid];
              this.emitState();
              this.broadcastMessage({
                type: 'queue_update',
                queue: this.state.queue,
              });
            }
          }
        }
        break;
      }
    }
  }

  private handlePong(t0: number, t_host: number): void {
    const t3 = Date.now();
    const rtt = Math.max(1, t3 - t0);
    this.currentLatencyMs = Math.round(rtt / 2);

    const offset = t_host - (t0 + t3) / 2;
    this.clockOffsetSamples.push(offset);
    if (this.clockOffsetSamples.length > CLOCK_SAMPLES_MAX) {
      this.clockOffsetSamples.shift();
    }

    const sorted = [...this.clockOffsetSamples].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    this.medianOffsetMs = Math.round(
      sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    );

    this.broadcastMessage({
      type: 'guest_diag',
      memberId: this.state.selfId,
      nickname: this.state.nickname,
      avatar: this.state.avatar,
      tag: this.state.tag,
      latencyMs: this.currentLatencyMs,
      clockOffsetMs: this.medianOffsetMs,
      driftMs: this.currentDriftMs,
    });
  }

  private updateHostDiagnostic(diag: {
    memberId: string;
    nickname: string;
    avatar?: string;
    tag?: string;
    latencyMs: number;
    clockOffsetMs: number;
    driftMs: number;
  }): void {
    const existingIdx = this.state.diagnostics.findIndex((d) => d.memberId === diag.memberId);
    const item: HostDiagnostic = {
      memberId: diag.memberId,
      nickname: diag.nickname,
      avatar: diag.avatar,
      tag: diag.tag,
      latencyMs: diag.latencyMs,
      clockOffsetMs: diag.clockOffsetMs,
      driftMs: diag.driftMs,
      lastUpdated: Date.now(),
    };

    if (existingIdx >= 0) {
      this.state.diagnostics[existingIdx] = item;
    } else {
      this.state.diagnostics.push(item);
    }

    const member = this.state.members.find((m) => m.id === diag.memberId);
    if (member) {
      member.latencyMs = diag.latencyMs;
      member.clockOffsetMs = diag.clockOffsetMs;
      member.driftMs = diag.driftMs;
      if (diag.avatar) member.avatar = diag.avatar;
      if (diag.tag) member.tag = diag.tag;
    }

    this.emitState();
  }

  public async hostSelectTrack(track: PartyTrack, options?: { skipHistoryPush?: boolean }): Promise<void> {
    if (this.state.role !== 'host') return;

    if (!isShareablePartyAudioUrl(track?.audioUrl)) {
      const errMsg = 'This song cannot be shared in Party because it uses a local path or lacks an authorized HTTPS audio URL.';
      this.state.errorMessage = errMsg;
      this.emitState();
      throw new Error(errMsg);
    }

    const stampedTrack = this.stampTrackAddedBy(track);

    if (!options?.skipHistoryPush && this.state.currentTrack && this.state.currentTrack.id !== stampedTrack.id) {
      this.state.history = [...this.state.history, this.state.currentTrack].slice(-20);
      this.broadcastMessage({
        type: 'history_update',
        history: this.state.history,
      });
    }

    // Requirement 4: unique commandId on load
    const opEpoch = this.roomSessionEpoch;
    this.currentCommandId = 'cmd_load_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    this.state.currentTrack = stampedTrack;
    this.state.playbackStatus = 'loading';
    this.state.errorMessage = null;
    this.state.skipVotes = []; // Reset votes on track change
    this.emitState();

    this.broadcastMessage({
      type: 'load',
      track: stampedTrack,
      commandId: this.currentCommandId,
      hostTimestamp: Date.now(),
    });

    if (this.playerHandlers.loadTrack) {
      const loaded = await this.playerHandlers.loadTrack(stampedTrack);
      if (opEpoch !== this.roomSessionEpoch || !this.state.roomCode || this.state.role !== 'host') {
        partyAudioEngine.stopAndUnload();
        return;
      }
      if (!loaded) {
        this.state.playbackStatus = 'paused';
        this.state.errorMessage = `Unable to stream "${stampedTrack.title}". The audio may be unavailable or unauthorized.`;
        this.emitState();
        this.broadcastCurrentHostState();
        return;
      }
    }

    const hostMember = this.state.members.find((m) => m.id === this.state.selfId);
    if (hostMember) hostMember.status = 'ready';
    this.emitState();

    const otherMembers = this.state.members.filter((m) => m.id !== this.state.selfId);
    if (otherMembers.length === 0) {
      this.hostStartParty();
      return;
    }

    if (this.readyCheckTimer) clearTimeout(this.readyCheckTimer);
    this.readyCheckTimer = setTimeout(() => {
      if (
        opEpoch === this.roomSessionEpoch &&
        this.state.roomCode &&
        this.state.role === 'host' &&
        this.state.playbackStatus === 'loading'
      ) {
        console.info('[PartyService] Ready timeout reached (10s), starting party playback...');
        this.hostStartParty();
      }
    }, READY_TIMEOUT_MS);
  }

  private checkAutoStartReadiness(): void {
    const otherMembers = this.state.members.filter((m) => m.id !== this.state.selfId);
    if (otherMembers.length === 0) return;

    const allReady = otherMembers.every((m) => m.status === 'ready');
    if (allReady) {
      if (this.readyCheckTimer) clearTimeout(this.readyCheckTimer);
      this.hostStartParty();
    }
  }

  public hostStartParty(): void {
    if (this.state.role !== 'host' || !this.state.roomCode) return;
    if (this.readyCheckTimer) clearTimeout(this.readyCheckTimer);

    // Requirement 4: unique commandId on start
    const startCmdId = 'cmd_start_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const targetStartTime = Date.now() + 3000;
    this.broadcastMessage({
      type: 'start_countdown',
      commandId: startCmdId,
      targetStartTime,
      hostTimestamp: Date.now(),
    });

    this.executeCountdown(targetStartTime);
  }

  private executeCountdown(targetStartTime: number): void {
    if (this.countdownTimer) clearInterval(this.countdownTimer);
    if (!this.state.roomCode || this.isIntentionalDisconnect) return;

    const countdownEpoch = this.roomSessionEpoch;
    this.state.playbackStatus = 'countdown';
    this.state.targetStartTime = targetStartTime;

    const tick = () => {
      if (countdownEpoch !== this.roomSessionEpoch || !this.state.roomCode || this.isIntentionalDisconnect) {
        if (this.countdownTimer) clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        return;
      }

      const adjustedTarget =
        this.state.role === 'guest' ? targetStartTime - this.medianOffsetMs : targetStartTime;

      const remainingMs = adjustedTarget - Date.now();

      if (remainingMs <= 0) {
        if (this.countdownTimer) clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        this.state.countdownNumber = null;
        this.state.playbackStatus = 'playing';
        this.emitState();

        if (this.playerHandlers.play) {
          this.playerHandlers.play().catch((err) => console.warn('[PartyService] play error:', err));
        }

        if (this.state.role === 'host') {
          this.broadcastCurrentHostState();
        }
        return;
      }

      const sec = Math.ceil(remainingMs / 1000);
      this.state.countdownNumber = Math.min(3, Math.max(1, sec));
      this.emitState();
    };

    tick();
    this.countdownTimer = setInterval(tick, 100);
  }

  private async bufferTrackAsGuest(track: PartyTrack): Promise<void> {
    if (!this.state.roomCode || this.isIntentionalDisconnect) return;
    if (!isShareablePartyAudioUrl(track?.audioUrl)) {
      this.state.playbackStatus = 'idle';
      this.state.errorMessage = 'Blocked an unverified or local audio track.';
      this.emitState();
      return;
    }
    const opEpoch = this.roomSessionEpoch;
    try {
      if (this.playerHandlers.loadTrack) {
        const loaded = await this.playerHandlers.loadTrack(track);
        if (opEpoch !== this.roomSessionEpoch || !this.state.roomCode || this.isIntentionalDisconnect) {
          partyAudioEngine.stopAndUnload();
          return;
        }
        if (!loaded) {
          this.state.playbackStatus = 'idle';
          this.state.errorMessage = `Unable to load "${track.title}". The audio file may be unavailable or unauthorized.`;
          this.emitState();
          this.broadcastMessage({
            type: 'member_status',
            memberId: this.state.selfId,
            status: 'idle',
          });
          return;
        }
      }
      if (opEpoch !== this.roomSessionEpoch || !this.state.roomCode) {
        partyAudioEngine.stopAndUnload();
        return;
      }
      this.state.playbackStatus = 'ready';
      this.emitState();

      this.broadcastMessage({
        type: 'member_status',
        memberId: this.state.selfId,
        status: 'ready',
      });
    } catch (err) {
      if (opEpoch !== this.roomSessionEpoch || !this.state.roomCode) return;
      console.warn('[PartyService] Guest buffering failed:', err);
      this.state.playbackStatus = 'idle';
      this.state.errorMessage = `Unable to buffer "${track.title}".`;
      this.emitState();
    }
  }

  public hostPlay(): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();
    this.state.playbackStatus = 'playing';
    this.emitState();

    if (this.playerHandlers.play) {
      this.playerHandlers.play().catch((err) => console.warn('hostPlay error:', err));
    }
    this.broadcastCurrentHostState();
  }

  public hostPause(): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();
    this.state.playbackStatus = 'paused';
    this.emitState();

    if (this.playerHandlers.pause) {
      this.playerHandlers.pause();
    }
    this.broadcastCurrentHostState();
  }

  public hostSeek(positionSeconds: number): void {
    if (this.state.role !== 'host') return;
    triggerHapticFeedback();
    const seekCmdId = 'cmd_seek_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    if (this.playerHandlers.seek) {
      this.playerHandlers.seek(positionSeconds);
    }
    this.addSyncLog('seek_performed', `Host seeked to ${positionSeconds.toFixed(1)}s`, {
      reason: 'host_seek_action',
      from: partyAudioEngine.currentTime,
      to: positionSeconds,
    });

    // Broadcast seek state immediately
    this.broadcastMessage({
      type: 'state',
      track: this.state.currentTrack,
      status: this.state.playbackStatus,
      positionMs: Math.round(positionSeconds * 1000),
      hostTimestamp: Date.now(),
      isSeek: true,
      seekCommandId: seekCmdId,
      commandId: this.currentCommandId,
    });
  }

  private broadcastHostRoomSettings(targetMemberId?: string): void {
    if (this.state.role !== 'host' || !this.state.roomCode) return;

    this.broadcastMessage({
      type: 'room_lock',
      isLocked: this.state.isLocked,
      targetMemberId,
    });

    this.broadcastMessage({
      type: 'skip_votes_update',
      skipVotes: this.state.skipVotes,
      autoSkipEnabled: this.state.autoSkipEnabled,
      targetMemberId,
    });

    this.broadcastMessage({
      type: 'set_guest_queue_permission',
      enabled: this.state.allowGuestQueue,
      targetMemberId,
    });
  }

  private broadcastCurrentHostState(): void {
    if (this.state.role !== 'host' || !this.state.roomCode) return;
    const posSec = this.playerHandlers.getCurrentPositionSeconds
      ? this.playerHandlers.getCurrentPositionSeconds()
      : partyAudioEngine.currentTime;

    this.broadcastMessage({
      type: 'state',
      track: this.state.currentTrack,
      status: this.state.playbackStatus,
      positionMs: Math.round(posSec * 1000),
      hostTimestamp: Date.now(),
      commandId: this.currentCommandId,
      isLocked: this.state.isLocked,
      autoSkipEnabled: this.state.autoSkipEnabled,
      allowGuestQueue: this.state.allowGuestQueue,
    });
  }

  private handleHostStateUpdate(msg: {
    track: PartyTrack | null;
    status: PartyPlaybackStatus;
    positionMs: number;
    hostTimestamp: number;
    commandId?: string;
    isSeek?: boolean;
    seekCommandId?: string;
    isLocked?: boolean;
    autoSkipEnabled?: boolean;
    allowGuestQueue?: boolean;
  }): void {
    if (this.state.role !== 'guest' || !this.state.roomCode || this.isIntentionalDisconnect) return;

    let settingsChanged = false;
    if (typeof msg.isLocked === 'boolean' && this.state.isLocked !== msg.isLocked) {
      this.state.isLocked = msg.isLocked;
      settingsChanged = true;
    }
    if (typeof msg.autoSkipEnabled === 'boolean' && this.state.autoSkipEnabled !== msg.autoSkipEnabled) {
      this.state.autoSkipEnabled = msg.autoSkipEnabled;
      settingsChanged = true;
    }
    if (typeof msg.allowGuestQueue === 'boolean' && this.state.allowGuestQueue !== msg.allowGuestQueue) {
      this.state.allowGuestQueue = msg.allowGuestQueue;
      settingsChanged = true;
    }

    // Track change via state (for newly joined guest or reconnect)
    if (msg.track && (!this.state.currentTrack || this.state.currentTrack.id !== msg.track.id)) {
      this.state.currentTrack = msg.track;
      this.state.skipVotes = [];
      this.lastReachedPositionMs = 0;
      this.bufferTrackAsGuest(msg.track);
    }

    if (msg.status === 'paused') {
      this.state.playbackStatus = 'paused';
      if (this.playerHandlers.pause) this.playerHandlers.pause();
      if (this.playerHandlers.seek) this.playerHandlers.seek(msg.positionMs / 1000);
      partyAudioEngine.setDriftSpeed(1.0);
      this.emitState();
      return;
    }

    if (settingsChanged && msg.status !== 'playing') {
      this.emitState();
    }

    if (msg.status === 'playing') {
      if (this.state.playbackStatus === 'ready' || (!partyAudioEngine.isPlaying && this.playerHandlers.play)) {
        this.state.playbackStatus = 'playing';
        if (this.playerHandlers.play) {
          this.playerHandlers.play().catch(() => {});
        }
      }

      // Requirement 5: Guest drift correction ONLY after the track has really started
      const isReallyStarted =
        this.state.playbackStatus === 'playing' &&
        partyAudioEngine.isPlaying &&
        this.state.currentTrack !== null;

      if (!isReallyStarted) {
        return;
      }

      // Requirement 5: Compare with target computed from host's reported position and clock offset,
      // using performance.now() for elapsed monotonic time and never Date.now() mixed with it.
      const transitEstMs = Math.max(0, this.currentLatencyMs);
      const targetPositionMs = Math.max(0, msg.positionMs + transitEstMs);

      const realPosSec = this.playerHandlers.getCurrentPositionSeconds?.() || partyAudioEngine.currentTime;
      const realPositionMs = Math.round(realPosSec * 1000);

      // Keep track of the highest position reached by playback
      this.lastReachedPositionMs = Math.max(this.lastReachedPositionMs, realPositionMs);

      const diffMs = realPositionMs - targetPositionMs;
      this.currentDriftMs = diffMs;
      const absDiff = Math.abs(diffMs);

      const nowPerf = performance.now();

      if (absDiff > 300) {
        // Seek only when drift is more than 300 ms and at least 3 seconds have passed since the last seek
        const timeSinceLastSeek = nowPerf - this.lastGuestSeekPerfMs;
        if (timeSinceLastSeek >= 3000) {
          const isExplicitHostSeek = Boolean(
            msg.isSeek && msg.seekCommandId && msg.seekCommandId !== this.lastProcessedSeekCommandId
          );

          if (isExplicitHostSeek) {
            this.lastProcessedSeekCommandId = msg.seekCommandId || null;
            if (this.playerHandlers.seek) {
              this.playerHandlers.seek(targetPositionMs / 1000);
            }
            this.lastGuestSeekPerfMs = nowPerf;
            this.lastReachedPositionMs = targetPositionMs;
            this.addSyncLog(
              'seek_performed',
              `Host seek synced: ${realPosSec.toFixed(1)}s -> ${(targetPositionMs / 1000).toFixed(1)}s`,
              { reason: 'host_seek_flag', from: realPosSec, to: targetPositionMs / 1000 }
            );
            partyAudioEngine.setDriftSpeed(1.0);
          } else {
            // Never seek to a position older than the last one reached unless the host actually seeked
            if (targetPositionMs < this.lastReachedPositionMs) {
              partyAudioEngine.setDriftSpeed(0.98);
              this.addSyncLog(
                'drift_corrected',
                `Protected playback: avoided jumping backward (${targetPositionMs}ms < ${this.lastReachedPositionMs}ms); rate set to 0.98x`,
                { diffMs, speed: 0.98 }
              );
            } else {
              if (this.playerHandlers.seek) {
                this.playerHandlers.seek(targetPositionMs / 1000);
              }
              this.lastGuestSeekPerfMs = nowPerf;
              this.lastReachedPositionMs = targetPositionMs;
              this.addSyncLog(
                'seek_performed',
                `Drift correction seek: ${realPosSec.toFixed(1)}s -> ${(targetPositionMs / 1000).toFixed(1)}s (drift ${diffMs}ms)`,
                { reason: 'drift > 300ms', from: realPosSec, to: targetPositionMs / 1000 }
              );
              partyAudioEngine.setDriftSpeed(1.0);
            }
          }
        }
      } else {
        // Below 300ms: adjust playbackRate by at most 2%
        if (absDiff < 40) {
          partyAudioEngine.setDriftSpeed(1.0);
        } else {
          const speed = diffMs > 0 ? 0.98 : 1.02; // +diff = ahead -> slow down; -diff = behind -> speed up
          partyAudioEngine.setDriftSpeed(speed);
          this.addSyncLog(
            'drift_corrected',
            `Drift ${diffMs > 0 ? '+' : ''}${diffMs}ms -> playbackRate ${speed}x`,
            { diffMs, speed }
          );
        }
      }

      this.emitState();
    }
  }

  private startPingTimer(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    const doPing = () => {
      if (this.state.role === 'guest' && this.state.isConnected) {
        if (this.isBotDemoRoom) {
          MockPartyBackend.handleGuestPingToBotHost(Date.now(), this.state.selfId, (pong) => {
            this.handleBroadcastMessage(pong);
          });
        } else {
          this.broadcastMessage({
            type: 'ping',
            fromId: this.state.selfId,
            t0: Date.now(),
          });
        }
      }
    };
    doPing();
    this.pingTimer = setInterval(doPing, PING_INTERVAL_MS);
  }

  private startHostStateBroadcastTimer(): void {
    if (this.stateBroadcastTimer) clearInterval(this.stateBroadcastTimer);
    this.stateBroadcastTimer = setInterval(() => {
      if (
        this.state.role === 'host' &&
        this.state.isConnected &&
        this.state.playbackStatus === 'playing'
      ) {
        this.broadcastCurrentHostState();
      }
    }, STATE_BROADCAST_INTERVAL_MS);
  }

  private startHostHeartbeatChecker(): void {
    if (this.hostHeartbeatChecker) clearInterval(this.hostHeartbeatChecker);
    this.hostHeartbeatChecker = setInterval(() => {
      if (this.state.role === 'guest' && this.state.isConnected) {
        const elapsed = Date.now() - this.lastHostSeenMs;
        if (elapsed > HOST_HEARTBEAT_TIMEOUT_MS) {
          console.warn('[PartyService] Host heartbeat timed out (>60s)');
          this.endPartyByHost('The host ended the party.');
        }
      }
    }, 5000);
  }

  private handleConnectionDrop(): void {
    if (!this.state.roomCode || this.isIntentionalDisconnect) return;

    // Pause party audio immediately on connection loss so it never plays uncontrolled
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.state.countdownNumber = null;
    if (this.state.playbackStatus === 'playing' || this.state.playbackStatus === 'countdown') {
      this.state.playbackStatus = 'paused';
    }
    if (this.playerHandlers.pause) {
      this.playerHandlers.pause();
    } else {
      partyAudioEngine.pause();
    }
    partyAudioEngine.setDriftSpeed(1.0);

    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.endPartyByHost('Connection to the party room was lost.');
      return;
    }

    this.state.isConnected = false;
    this.state.isReconnecting = true;
    this.state.errorMessage = 'Connection lost, reconnecting...';
    this.emitState();

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.totalReconnectAttempts += 1;
    const attemptNumber = this.reconnectAttempts + 1;
    const delay = Math.min(10000, 1000 * Math.pow(2, this.reconnectAttempts++));
    const reconnectEpoch = this.roomSessionEpoch;

    AppLogger.warning(
      'JTECParty',
      'party_reconnect_scheduled',
      `Scheduling Realtime reconnect #${attemptNumber} in ${delay}ms`,
      { roomCode: this.state.roomCode, attemptNumber, delayMs: delay },
      'jtec_party'
    );

    this.reconnectTimer = setTimeout(async () => {
      if (reconnectEpoch !== this.roomSessionEpoch || !this.state.roomCode || this.isIntentionalDisconnect) return;
      try {
        if (this.channel) {
          this.isIntentionalDisconnect = true;
          try {
            await this.channel.unsubscribe();
          } catch {}
          this.isIntentionalDisconnect = false;
        }
        if (reconnectEpoch !== this.roomSessionEpoch || !this.state.roomCode) return;
        await this.connectChannel(this.state.roomCode, this.state.role);
      } catch (err) {
        if (reconnectEpoch !== this.roomSessionEpoch || !this.state.roomCode) return;
        console.warn('[PartyService] Reconnect attempt failed:', err);
        this.recordDiagnosticError(
          `Reconnect attempt #${attemptNumber} failed: ${sanitizeLogText(err)}`,
          'party_reconnect_failed',
          { attemptNumber }
        );
        this.handleConnectionDrop();
      }
    }, delay);
  }

  private handleForegroundReturn(): void {
    if (!this.state.roomCode) return;
    this.lastHostSeenMs = Date.now();
    if (this.state.role === 'guest' && this.state.isConnected) {
      this.broadcastMessage({
        type: 'hello',
        memberId: this.state.selfId,
        partyId: this.state.partyId,
        accountId: this.state.partyId,
        nickname: this.state.nickname,
        avatar: this.state.avatar,
        avatarUrl: this.state.avatarUrl,
        tag: this.state.tag,
      });
      this.broadcastMessage({
        type: 'ping',
        fromId: this.state.selfId,
        t0: Date.now(),
      });
    } else if (this.state.role === 'host' && this.state.isConnected) {
      this.broadcastCurrentHostState();
    }
  }

  private endPartyByHost(reason: string): void {
    this.state.errorMessage = reason;
    this.leaveRoom(false, true);
  }

  /**
   * Leave room, stop & unload dedicated party playback, revoke temporary URLs,
   * and restore normal playback controls & media metadata without touching normal audioEngine.
   */
  public async leaveRoom(notifyHost = true, preserveError = false): Promise<void> {
    triggerHapticFeedback();
    this.isIntentionalDisconnect = true;
    this.roomSessionEpoch += 1;

    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.stateBroadcastTimer) clearInterval(this.stateBroadcastTimer);
    if (this.countdownTimer) clearInterval(this.countdownTimer);
    if (this.readyCheckTimer) clearTimeout(this.readyCheckTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.hostHeartbeatChecker) clearInterval(this.hostHeartbeatChecker);
    this.pingTimer = null;
    this.stateBroadcastTimer = null;
    this.countdownTimer = null;
    this.readyCheckTimer = null;
    this.reconnectTimer = null;
    this.hostHeartbeatChecker = null;

    // Immediately stop and unload party audio + revoke blob URLs
    if (this.playerHandlers.stopAndUnload) {
      try {
        this.playerHandlers.stopAndUnload();
      } catch {}
    }
    partyAudioEngine.stopAndUnload();

    if (this.isBotDemoRoom) {
      MockPartyBackend.stopBotHostRoom();
      this.isBotDemoRoom = false;
    }

    if (!preserveError) {
      this.roomChannelStatus = 'IDLE';
    }

    const activeChannel = this.channel;
    const wasHostConnected = Boolean(activeChannel && this.state.role === 'host' && notifyHost && this.state.isConnected);
    const closePayload = wasHostConnected
      ? {
          type: 'close_room',
          reason: 'The host ended the party.',
          senderId: this.state.selfId,
          seq: ++this.broadcastSeq,
        }
      : null;
    this.channel = null;

    // Clear party media session and restore preserved normal metadata/state
    this.lastMediaSessionSignature = '';
    MediaSessionManager.registerPartyActionHandlers(null);
    const clearMediaPromise = MediaSessionManager.clearPartyMediaSession().catch(() => {});

    // Clear sync tracking caches so stale messages or subsequent rooms cannot collide
    this.lastSeenSeqBySender.clear();
    this.lastProcessedLoadCommandId = null;
    this.lastProcessedStartCommandId = null;
    this.lastProcessedSeekCommandId = null;
    this.currentCommandId = '';
    this.lastGuestSeekPerfMs = 0;
    this.lastReachedPositionMs = 0;
    this.clockOffsetSamples = [];
    this.medianOffsetMs = 0;
    this.currentLatencyMs = 0;
    this.currentDriftMs = 0;

    this.realPresenceMembers = [];
    this.botMembers = [];
    this.botDiagnostics = [];

    this.state = {
      roomCode: null,
      role: 'guest',
      selfId: this.state.selfId,
      partyId: this.state.partyId,
      nickname: this.state.nickname,
      avatar: this.state.avatar,
      avatarUrl: this.state.avatarUrl,
      tag: this.state.tag,
      isLocked: false,
      members: [],
      currentTrack: null,
      playbackStatus: 'idle',
      countdownNumber: null,
      isConnected: false,
      isReconnecting: false,
      errorMessage: preserveError ? this.state.errorMessage : null,
      targetStartTime: null,
      diagnostics: [],
      skipVotes: [],
      autoSkipEnabled: false,
      queue: [],
      history: [],
      allowGuestQueue: false,
      chatMessages: [],
      activeReactions: [],
      isReactionsMuted: this.state.isReactionsMuted,
      syncLogs: this.state.syncLogs || [],
    };

    this.isIntentionalDisconnect = false;
    this.emitState();
    await clearMediaPromise;

    if (activeChannel) {
      if (closePayload) {
        try {
          await activeChannel.send({
            type: 'broadcast',
            event: 'party_msg',
            payload: closePayload,
          });
        } catch {
          // ignore network errors when ending party
        }
      }
      try {
        await activeChannel.untrack();
        await activeChannel.unsubscribe();
      } catch (e) {
        console.warn('[PartyService] Channel cleanup error:', e);
      }
    }
  }

  public getRoomChannelStatus(): PartyRealtimeStatus {
    return this.roomChannelStatus;
  }

  public clearErrorMessage(): void {
    this.state.errorMessage = null;
    this.emitState();
  }
}

export const PartyService = new PartyServiceClass();
