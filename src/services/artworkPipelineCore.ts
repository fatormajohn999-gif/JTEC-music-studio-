// ==============================================================================
// JTEC MUSIC — AUTOMATIC AI ARTWORK STYLE, QUOTA & VALIDATION CORE
// ==============================================================================
// Pure deterministic helpers shared by frontend tests/UI and mirrored into the
// `music-admin` Edge Function so prompt building, rate-limit header parsing,
// real-cover detection, and generated-image byte validation are unit-tested.

export const CLOUDFLARE_FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';

export const ALLOWED_AUTO_ARTWORK_CATALOGS = ['love_chill', 'afrobeat', 'nasheed', 'jtec_main'] as const;
export type ArtworkCatalogTarget = (typeof ALLOWED_AUTO_ARTWORK_CATALOGS)[number];

/**
 * Checks whether a stored `cover_url` / `artwork_url` represents genuine raster artwork.
 * Empty values, procedural `data:image/svg+xml` placeholders, and malformed strings
 * are treated as missing real artwork so the automatic pipeline generates one.
 */
export function hasValidRealCoverUrl(rawUrl: string | null | undefined): boolean {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;
  if (/^data:image\/svg\+xml/i.test(clean)) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|avif);base64,[a-z0-9+/=]{16,}/i.test(clean)) {
    return true;
  }
  try {
    const parsed = new URL(clean);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export interface TrackIdentityInput {
  catalog: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  mood?: string;
  fileName?: string;
  musicBrainzGenre?: string;
  geminiGenre?: string;
  geminiMood?: string;
  geminiTheme?: string;
}

export interface ResolvedTrackIdentity {
  cleanTitle: string;
  cleanArtist: string;
  genre: string;
  mood: string;
  atmosphere: string;
  palette: string;
  archetype: string;
  pose: string;
  setting: string;
}

function cleanFileNoise(raw: string): string {
  return String(raw || '')
    .replace(/^\d{10,16}_[a-z0-9]{4,12}_/i, '')
    .replace(/\.(mp3|m4a|wav|flac|ogg|opus|aac|webm)$/i, '')
    .replace(/\[(official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|hd|hq|320kbps|128kbps)\]/gi, ' ')
    .replace(/\((official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|audio)\)/gi, ' ')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stableHashInt(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

const ARCHETYPE_POOL = [
  'a nimble hooded shadow-shinobi runner with flowing silk scarf and luminous headband',
  'a serene moonlit kunoichi warrior with twin katana scabbards and wind-tousled hair',
  'a young mystic shinobi musician carrying a lacquered flute and etched scroll',
  'an agile rooftop phantom ninja in sleek indigo cloak with glowing chakram runes',
  'a lone wandering desert-wind shinobi with draped cloak and woven mask at half-draw',
  'a spirited street-style cyber-ninja youth wearing modern acoustic headphones over ninja wraps',
  'a disciplined temple-guard shinobi meditating with floating origami paper talismans',
  'a swift forest-canopy scout ninja crouched on ancient cedar limbs with mist-wreathed blade',
];

const POSE_POOL = [
  'medium three-quarter portrait pausing mid-stride across wind-swept tiles, calm determined gaze',
  'dynamic angled silhouette leaping cleanly across glowing silhouettes against sky light',
  'relaxed meditative side-profile sitting gracefully on a lantern-lit ledge',
  'expressive emotional close-to-mid shot turning slightly over shoulder as petals drift past',
  'kinetic balanced stance holding a resonant instrument beside sheathed steel',
  'warm intimate gaze looking up toward floating paper lanterns under soft rim lighting',
];

const LIGHTING_AND_MOODS: Array<{
  match: RegExp;
  mood: string;
  atmosphere: string;
  palette: string;
  setting: string;
}> = [
  {
    match: /(nasheed|spiritual|prayer|quran|devotion|peace|dua|dhikr|sabr|hymn|acoustic|faith|ramadan)/i,
    mood: 'Peaceful Devotion',
    atmosphere: 'serene moonlit contemplation, quiet spiritual warmth, drifting golden dust motes',
    palette: 'deep midnight indigo, soft crescent silver, antique warm gold, ivory highlights',
    setting: 'high cliffside stone sanctuary overlooking silver clouds and calm reflective water',
  },
  {
    match: /(love|romance|chill|r&b|soul|heart|slow|night|midnight|dream|velvet|lofi|sleep|rain)/i,
    mood: 'Warm Velvet Midnight',
    atmosphere: 'intimate lo-fi twilight romance, gentle lantern bokeh, drifting cherry blossoms in soft breeze',
    palette: 'velvet plum, dusky rose-coral, twilight teal, warm amber lantern glow',
    setting: 'quiet lantern-lit wooden veranda beside misty mirror-lake under violet dusk sky',
  },
  {
    match: /(afrobeat|afro|amapiano|lagos|party|dance|groove|hype|energy|vibe|bass|trap|hip\s*hop|drum|festival)/i,
    mood: 'Electric Kinetic Groove',
    atmosphere: 'vibrant rhythmic kinetic energy, glowing ink-brush motion trails and dynamic beat waves',
    palette: 'electric cyan, sunset tangerine, royal violet, deep obsidian shadows',
    setting: 'neon-lit rain-slicked pagoda skyline blending ancestral eaves with futuristic horizon light',
  },
  {
    match: /(sad|pain|tears|lonely|broken|alone|memory|ghost|shadow|dark|drill|storm|thunder)/i,
    mood: 'Stormy Melancholy',
    atmosphere: 'cinematic rainfall reflections, lone wind-blown cloak, brooding dramatic rim light',
    palette: 'stormy slate blue, cold silver rain, subtle crimson ember accent, charcoal contrast',
    setting: 'rain-drenched bamboo grove and mist-shrouded stone bridge at blue hour',
  },
];

export function inferTrackIdentity(input: TrackIdentityInput): ResolvedTrackIdentity {
  const fileCleaned = cleanFileNoise(input.fileName || '');
  const rawTitle = cleanFileNoise(input.title || '');
  const cleanTitle =
    rawTitle && !/^(untitled|track|audio|song|unknown)$/i.test(rawTitle)
      ? rawTitle
      : fileCleaned || 'Untitled Track';

  const rawArtist = String(input.artist || '').trim();
  const cleanArtist =
    rawArtist && !/^(unknown|unknown artist)$/i.test(rawArtist) ? rawArtist : 'Independent Artist';

  const catalogDefaultGenre =
    input.catalog === 'nasheed'
      ? 'Nasheed'
      : input.catalog === 'afrobeat'
      ? 'Afrobeat'
      : input.catalog === 'love_chill'
      ? 'Love & Chill'
      : 'Music';

  const rawGenre = String(input.geminiGenre || input.musicBrainzGenre || input.genre || '').trim();
  const genre =
    rawGenre && !/^(music|unknown|other|general)$/i.test(rawGenre) ? rawGenre : catalogDefaultGenre;

  const combinedText = [
    cleanTitle,
    cleanArtist,
    input.album || '',
    genre,
    input.geminiMood || input.mood || '',
    input.geminiTheme || '',
    input.catalog,
  ].join(' ');

  let moodProfile = LIGHTING_AND_MOODS[0];
  let matched = false;
  for (const candidate of LIGHTING_AND_MOODS) {
    if (candidate.match.test(combinedText)) {
      moodProfile = candidate;
      matched = true;
      break;
    }
  }
  if (!matched) {
    moodProfile =
      input.catalog === 'nasheed'
        ? LIGHTING_AND_MOODS[0]
        : input.catalog === 'love_chill'
        ? LIGHTING_AND_MOODS[1]
        : LIGHTING_AND_MOODS[2];
  }

  const mood = String(input.geminiMood || input.mood || '').trim() || moodProfile.mood;
  const seed = stableHashInt(`${input.catalog}:${cleanTitle}:${cleanArtist}:${genre}:${mood}`);

  return {
    cleanTitle,
    cleanArtist,
    genre,
    mood,
    atmosphere: input.geminiTheme ? `${moodProfile.atmosphere}, ${input.geminiTheme}` : moodProfile.atmosphere,
    palette: moodProfile.palette,
    archetype: ARCHETYPE_POOL[seed % ARCHETYPE_POOL.length],
    pose: POSE_POOL[(seed >>> 3) % POSE_POOL.length],
    setting: moodProfile.setting,
  };
}

/**
 * Generates an original ninja-themed anime square cover prompt tuned to song genre & mood.
 * Enforces strict originality (never uses copyrighted Naruto characters or movie stills)
 * and zero embedded typography/text so covers remain crisp in small mobile thumbnails.
 */
export function buildNinjaAnimeCoverPrompt(
  identity: ResolvedTrackIdentity,
  variationSeed?: string | number
): { prompt: string; negativeGuard: string; numericSeed: number } {
  const seedMaterial = `${identity.cleanTitle}|${identity.cleanArtist}|${identity.genre}|${identity.mood}|${variationSeed ?? 1}`;
  const numericSeed = (stableHashInt(seedMaterial) % 2147483000) + 1;

  const negativeGuard =
    'completely original character design, not Naruto Uzumaki, not Sasuke, not Kakashi, not any existing copyrighted anime franchise character, no movie screenshots, no official anime promo posters, no text, no letters, no watermark, no signature, no typography';

  const prompt = [
    `High-craft original modern 2D anime album cover illustration in 1:1 square format inspired by ${identity.genre} song moods (${identity.mood}).`,
    `Subject: ${identity.archetype}, ${identity.pose}.`,
    `Environment & Composition: ${identity.setting}, clean focal silhouette designed for crystal-clear mobile thumbnail legibility, expressive shading and painted anime sky.`,
    `Lighting & Palette: ${identity.atmosphere}; color harmony of ${identity.palette}.`,
    `Visual Craft: rich cel-shaded linework paired with painterly atmospheric depth, dramatic rim lighting, completely original ninja-themed anime aesthetics.`,
    `Strict Constraints: ${negativeGuard}.`,
  ].join(' ');

  return { prompt, negativeGuard, numericSeed };
}

export interface CloudflareRateLimitInfo {
  isRateLimit: boolean;
  isDailyQuotaExhausted: boolean;
  waitSeconds: number;
  retryAfterIso: string;
  remaining: number | null;
  reason: string;
}

/**
 * Computes UTC midnight ISO timestamp (when Cloudflare Workers AI daily Neurons reset).
 */
export function computeNextUtcMidnightIso(nowMs = Date.now()): string {
  const now = new Date(nowMs);
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 1, 0, 0);
  return new Date(next).toISOString();
}

/**
 * Parses Cloudflare HTTP 429 / quota headers (`Retry-After`, `Ratelimit: "default";r=0;t=30`,
 * `Ratelimit-Policy`) and Workers AI JSON error payloads (`1015`, `3021`, daily neurons).
 */
export function parseCloudflareRateLimitHeaders(
  status: number,
  headers: Headers | Record<string, string | null | undefined>,
  errorBody: any,
  nowMs = Date.now()
): CloudflareRateLimitInfo {
  const readHeader = (name: string): string => {
    if (typeof (headers as Headers)?.get === 'function') {
      return (headers as Headers).get(name) || '';
    }
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers || {})) {
      if (k.toLowerCase() === target && v != null) return String(v);
    }
    return '';
  };

  const retryAfterRaw = readHeader('retry-after').trim();
  const rateLimitRaw = readHeader('ratelimit').trim();

  let remaining: number | null = null;
  let resetDeltaSeconds: number | null = null;

  if (rateLimitRaw) {
    const rMatch = rateLimitRaw.match(/(?:^|[;\s,])r\s*=\s*(\d+)/i);
    const tMatch = rateLimitRaw.match(/(?:^|[;\s,])t\s*=\s*(\d+)/i);
    if (rMatch?.[1]) remaining = Number(rMatch[1]);
    if (tMatch?.[1]) resetDeltaSeconds = Number(tMatch[1]);
  }

  let retryAfterSeconds: number | null = null;
  if (retryAfterRaw) {
    if (/^\d+$/.test(retryAfterRaw)) {
      retryAfterSeconds = Number(retryAfterRaw);
    } else {
      const parsedDate = Date.parse(retryAfterRaw);
      if (Number.isFinite(parsedDate)) {
        retryAfterSeconds = Math.max(1, Math.ceil((parsedDate - nowMs) / 1000));
      }
    }
  }

  const errList = Array.isArray(errorBody?.errors) ? errorBody.errors : [];
  const errCodes = errList.map((e: any) => Number(e?.code)).filter((n: number) => Number.isFinite(n));
  const rawMessage = [
    errorBody?.error,
    ...errList.map((e: any) => e?.message),
  ]
    .filter(Boolean)
    .join(' ');

  const isDailyText = /(daily|neurons?|free\s*tier|quota\s*exceeded|day\s*limit|allocation)/i.test(rawMessage);
  const isRateLimit =
    status === 429 ||
    errCodes.includes(1015) ||
    errCodes.includes(3021) ||
    /rate\s*limit|too\s*many\s*requests/i.test(rawMessage) ||
    remaining === 0;

  const isDailyQuotaExhausted =
    isDailyText ||
    (isRateLimit && (retryAfterSeconds !== null && retryAfterSeconds > 1800)) ||
    (isRateLimit && (resetDeltaSeconds !== null && resetDeltaSeconds > 1800));

  let waitSeconds = retryAfterSeconds ?? resetDeltaSeconds ?? (isRateLimit ? 60 : 0);
  let retryAfterIso = new Date(nowMs + Math.max(1, waitSeconds) * 1000).toISOString();

  if (isDailyQuotaExhausted && waitSeconds < 600) {
    retryAfterIso = computeNextUtcMidnightIso(nowMs);
    waitSeconds = Math.max(60, Math.ceil((Date.parse(retryAfterIso) - nowMs) / 1000));
  }

  const reason =
    rawMessage ||
    (isDailyQuotaExhausted
      ? 'Cloudflare Workers AI daily free Neurons limit reached; scheduled resume after reset.'
      : isRateLimit
      ? `Cloudflare rate limit active; retry after ${waitSeconds}s.`
      : '');

  return {
    isRateLimit,
    isDailyQuotaExhausted,
    waitSeconds,
    retryAfterIso,
    remaining,
    reason,
  };
}

export function computeExponentialBackoffSeconds(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(8, Math.floor(attempt || 1)));
  // 15s, 30s, 60s, 120s, 240s (capped at 15 min)
  return Math.min(900, 15 * Math.pow(2, safeAttempt - 1));
}

export type ValidImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

/**
 * Validates raw binary image bytes via magic header inspection (PNG, JPEG, or WebP)
 * and safe size boundaries (1 KB .. 6 MB) before writing to Supabase Storage.
 */
export function validateGeneratedImageBytes(bytes: Uint8Array): {
  ok: true;
  mimeType: ValidImageMime;
  ext: 'png' | 'jpg' | 'webp';
} | {
  ok: false;
  error: string;
} {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 512) {
    return { ok: false, error: 'Generated image payload is empty or corrupted (< 512 bytes).' };
  }
  if (bytes.byteLength > 6 * 1024 * 1024) {
    return { ok: false, error: 'Generated image exceeds safe 6 MB artwork limit.' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { ok: true, mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ok: true, mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ok: true, mimeType: 'image/webp', ext: 'webp' };
  }

  return { ok: false, error: 'Image bytes failed PNG/JPEG/WebP magic-header verification.' };
}
