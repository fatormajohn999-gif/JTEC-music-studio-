// ==============================================================================
// JTEC MUSIC — SERVER-BACKED AI MUSIC MANAGER & GEMINI SETTINGS CLIENT API
// ==============================================================================
// All Gemini API keys and Gemini SDK calls live strictly server-side inside
// the privileged AAL2 `music-admin` Edge Function (`jtec_main`).
// Never stores, caches, or logs raw API keys on the client.

import { SupabaseClient } from '@supabase/supabase-js';
import { CloudSong } from '../types/music';
import { CloudCategoryKey } from './supabase';
import { invokeMusicAdminEdge, MusicAdminApiOptions } from './musicAdminApi';
import { MusicBrainzCandidate } from './musicBrainz';

export interface GeminiKeyStatus {
  configured: boolean;
  source: 'database' | 'env' | 'none';
  hasDatabaseKey: boolean;
  hasEnvKey: boolean;
  keyHint: string | null;
  updatedAt: string | null;
  secretsTableReady: boolean;
}

export interface GeminiConnectionTestResult {
  ok: true;
  model: string;
  source: 'database' | 'env' | 'none';
  keyHint: string | null;
  reply: string;
  latencyMs: number;
}

export interface AiMetadataSuggestion {
  title: string;
  artist: string;
  genre: string;
  album: string;
  mood: string;
  reasoning: string;
}

export interface AiCoverPreviewResult {
  model: string;
  imageDataUrl: string;
  mimeType: string;
}

export async function getGeminiKeyStatus(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<GeminiKeyStatus> {
  const res = await invokeMusicAdminEdge<{
    ok: true;
    configured: boolean;
    source: 'database' | 'env' | 'none';
    hasDatabaseKey: boolean;
    hasEnvKey: boolean;
    keyHint: string | null;
    updatedAt: string | null;
    secretsTableReady: boolean;
  }>(adminClient, { action: 'gemini-status' }, options);

  return {
    configured: Boolean(res.configured),
    source: res.source || 'none',
    hasDatabaseKey: Boolean(res.hasDatabaseKey),
    hasEnvKey: Boolean(res.hasEnvKey),
    keyHint: res.keyHint || null,
    updatedAt: res.updatedAt || null,
    secretsTableReady: res.secretsTableReady !== false,
  };
}

export async function saveGeminiKey(
  adminClient: SupabaseClient | null,
  apiKey: string,
  options: MusicAdminApiOptions = {}
): Promise<GeminiKeyStatus> {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed || trimmed.length < 20 || /\s/.test(trimmed)) {
    throw new Error('Enter a valid Gemini API key (at least 20 characters, no spaces).');
  }

  const res = await invokeMusicAdminEdge<{
    ok: true;
    configured: boolean;
    source: 'database' | 'env' | 'none';
    hasDatabaseKey: boolean;
    hasEnvKey: boolean;
    keyHint: string | null;
    updatedAt: string | null;
    secretsTableReady: boolean;
  }>(adminClient, { action: 'gemini-save-key', apiKey: trimmed }, options);

  return {
    configured: Boolean(res.configured),
    source: res.source || 'none',
    hasDatabaseKey: Boolean(res.hasDatabaseKey),
    hasEnvKey: Boolean(res.hasEnvKey),
    keyHint: res.keyHint || null,
    updatedAt: res.updatedAt || null,
    secretsTableReady: res.secretsTableReady !== false,
  };
}

export async function removeGeminiKey(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<GeminiKeyStatus> {
  const res = await invokeMusicAdminEdge<{
    ok: true;
    configured: boolean;
    source: 'database' | 'env' | 'none';
    hasDatabaseKey: boolean;
    hasEnvKey: boolean;
    keyHint: string | null;
    updatedAt: string | null;
    secretsTableReady: boolean;
  }>(adminClient, { action: 'gemini-remove-key' }, options);

  return {
    configured: Boolean(res.configured),
    source: res.source || 'none',
    hasDatabaseKey: Boolean(res.hasDatabaseKey),
    hasEnvKey: Boolean(res.hasEnvKey),
    keyHint: res.keyHint || null,
    updatedAt: res.updatedAt || null,
    secretsTableReady: res.secretsTableReady !== false,
  };
}

export async function testGeminiConnection(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<GeminiConnectionTestResult> {
  return invokeMusicAdminEdge<GeminiConnectionTestResult>(
    adminClient,
    { action: 'gemini-test-connection' },
    options
  );
}

export async function suggestSongMetadataWithAi(
  adminClient: SupabaseClient | null,
  params: {
    catalog: CloudCategoryKey;
    song: CloudSong;
    musicBrainzMatch?: MusicBrainzCandidate | null;
  },
  options: MusicAdminApiOptions = {}
): Promise<{ model: string; suggestion: AiMetadataSuggestion }> {
  const res = await invokeMusicAdminEdge<{
    ok: true;
    model: string;
    suggestion: AiMetadataSuggestion;
  }>(
    adminClient,
    {
      action: 'ai-suggest-metadata',
      catalog: params.catalog,
      song: {
        id: params.song.id,
        title: params.song.title,
        artist: params.song.artist,
        album: params.song.album || '',
        genre: params.song.genre || '',
        mood: params.song.mood || '',
        file_name: params.song.file_name,
        duration: params.song.duration,
      },
      musicBrainzMatch: params.musicBrainzMatch
        ? {
            title: params.musicBrainzMatch.title,
            artist: params.musicBrainzMatch.artist,
            album: params.musicBrainzMatch.album,
            suggestedGenre: params.musicBrainzMatch.suggestedGenre,
            releaseDate: params.musicBrainzMatch.releaseDate,
            score: params.musicBrainzMatch.score,
          }
        : null,
    },
    options
  );

  return { model: res.model, suggestion: res.suggestion };
}

export async function generateSongCoverPreviewWithAi(
  adminClient: SupabaseClient | null,
  params: {
    song: CloudSong;
    stylePrompt?: string;
    variationHint?: string;
  },
  options: MusicAdminApiOptions = {}
): Promise<AiCoverPreviewResult> {
  const res = await invokeMusicAdminEdge<{
    ok: true;
    model: string;
    imageDataUrl: string;
    mimeType: string;
  }>(
    adminClient,
    {
      action: 'ai-generate-cover',
      song: {
        id: params.song.id,
        title: params.song.title,
        artist: params.song.artist,
        genre: params.song.genre || '',
        mood: params.song.mood || '',
        album: params.song.album || '',
      },
      stylePrompt: params.stylePrompt || '',
      variationHint: params.variationHint || String(Date.now()),
    },
    options
  );

  return {
    model: res.model,
    imageDataUrl: res.imageDataUrl,
    mimeType: res.mimeType,
  };
}
