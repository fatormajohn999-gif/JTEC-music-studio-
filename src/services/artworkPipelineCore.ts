// ==============================================================================
// JTEC MUSIC — AUTOMATIC AI ARTWORK STYLE, GALLERY, STATS & QUOTA CORE
// ==============================================================================
// Pure deterministic helpers shared by frontend tests/UI and mirrored into the
// `music-admin` Edge Function so Naruto Shippuden-inspired prompt building,
// gallery metadata encoding, accurate daily stats, rate-limit header parsing,
// real-cover detection, and generated-image byte validation are unit-tested.

export const CLOUDFLARE_FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';

export const ALLOWED_AUTO_ARTWORK_CATALOGS = ['love_chill', 'afrobeat', 'nasheed', 'jtec_main'] as const;
export type ArtworkCatalogTarget = (typeof ALLOWED_AUTO_ARTWORK_CATALOGS)[number];

export type ArtworkReviewStatus = 'pending_review' | 'approved' | 'rejected' | 'applied';

export type ArtworkNotificationType =
  | 'generated'
  | 'saved'
  | 'applied'
  | 'approved'
  | 'rejected'
  | 'failed'
  | 'quota_paused';

export type ArtworkMoodTag =
  | 'sad'
  | 'romantic'
  | 'peaceful'
  | 'energetic'
  | 'dark'
  | 'inspirational';

export type ArtworkAnalysisSource = 'metadata' | 'metadata_plus_audio_sample';

export interface ArtworkJobMeta {
  v: 2;
  summary: string;
  character: string;
  style: string;
  expression: string;
  pose: string;
  scene: string;
  prompt: string;
  reviewStatus: ArtworkReviewStatus;
  applied: boolean;
  appliedAt: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  previousCoverUrl: string | null;
  autoApplied: boolean;
  analysisSource?: ArtworkAnalysisSource;
  analysisSummary?: string | null;
}

export interface ArtworkNotification {
  id: string;
  type: ArtworkNotificationType;
  title: string;
  message: string;
  jobId: string | null;
  songId: string | null;
  songTitle: string | null;
  targetProject: ArtworkCatalogTarget | null;
  coverUrl: string | null;
  createdAt: string;
  read: boolean;
}

export interface ArtworkDailyStats {
  generatedToday: number;
  pendingReview: number;
  applied: number;
  failed: number;
  totalGenerated: number;
  rejected: number;
  pending: number;
  processing: number;
  retryWait: number;
}

/**
 * Exact confirmed JTEC application icon / logo fallback filenames (not genuine song covers).
 * Verified from `src/components/FullPlayer.tsx` (`./pwa-192x192.png`), `public/manifest.json`,
 * `public/icons/`, and `public/logos/`.
 */
export const KNOWN_FALLBACK_COVER_FILENAMES = [
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-maskable-512.png',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
  'favicon.svg',
  'jtec-android-apk-icon.svg',
  'jtec-android-apk-logo.svg',
  'jtec-pwa-icon.svg',
  'jtec-pwa-logo.svg',
  'jtec-pwa-maskable.svg',
  'jtec-website-logo.svg',
] as const;

const KNOWN_FALLBACK_FILENAME_SET = new Set<string>(KNOWN_FALLBACK_COVER_FILENAMES);

const KNOWN_DEFAULT_COVER_PATH_PATTERN =
  /(?:^|\/)(?:default[-_]?cover|placeholder(?:[-_]?cover|[-_]?art|[-_]?artwork)?|no[-_]?cover|missing[-_]?cover|fallback[-_]?cover|album[-_]?placeholder|cover[-_]?placeholder)(?:\.(?:png|jpe?g|webp|svg|avif|gif))?$/i;

function extractNormalizedPathForCoverCheck(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';

  let pathname = clean;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
      const parsed = new URL(clean);
      pathname = parsed.pathname;
    } else {
      pathname = clean.split(/[?#]/)[0];
    }
  } catch {
    pathname = clean.split(/[?#]/)[0];
  }

  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep raw pathname if percent-encoding is malformed
  }

  return pathname.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}

/**
 * Checks whether a cover URL/path matches a known JTEC app icon asset,
 * procedural SVG placeholder, or explicit default-cover/placeholder path.
 * Handles relative paths (`./pwa-192x192.png`), absolute URLs, Supabase Storage URLs,
 * and URLs with query/hash parameters. Does NOT classify repeated images or arbitrary
 * images hosted on JTEC's domain as fallbacks.
 */
export function isKnownFallbackCoverUrl(rawUrl: string | null | undefined): boolean {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;

  if (/^data:image\/svg\+xml/i.test(clean)) return true;

  const normalizedPath = extractNormalizedPathForCoverCheck(clean);
  if (!normalizedPath) return false;

  const segments = normalizedPath.split('/').filter(Boolean);
  const basename = segments[segments.length - 1] || '';
  if (basename && KNOWN_FALLBACK_FILENAME_SET.has(basename)) {
    return true;
  }

  // Match timestamp-prefixed uploads in Supabase Storage (e.g. `1730000000_ab12cd_pwa-192x192.png`)
  if (basename) {
    const withoutUploadPrefix = basename.replace(/^\d{10,16}_[a-z0-9]{4,12}_/i, '');
    if (withoutUploadPrefix && KNOWN_FALLBACK_FILENAME_SET.has(withoutUploadPrefix)) {
      return true;
    }
  }

  if (KNOWN_DEFAULT_COVER_PATH_PATTERN.test(normalizedPath)) {
    return true;
  }

  return false;
}

/**
 * Checks whether a stored `cover_url` / `artwork_url` represents genuine raster artwork.
 * Empty values, procedural `data:image/svg+xml` placeholders, known JTEC app icon
 * fallbacks (`./pwa-192x192.png`, etc.), default-cover/placeholder paths, and malformed
 * strings are treated as missing real artwork so the automatic pipeline generates one.
 */
export function hasValidRealCoverUrl(rawUrl: string | null | undefined): boolean {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;
  if (isKnownFallbackCoverUrl(clean)) return false;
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

export type SongCoverInspectionStatus = 'valid' | 'missing' | 'fallback' | 'invalid';

export interface SongCoverInspectionResult {
  hasValidCover: boolean;
  validCoverUrl: string | null;
  status: SongCoverInspectionStatus;
  rawArtworkUrl: string;
  rawCoverUrl: string;
  reason: string;
}

/**
 * Inspects BOTH `artwork_url` and `cover_url` on a song record.
 * If either contains genuine artwork, preserves and returns it.
 * Otherwise classifies the record as missing, fallback, or invalid.
 */
export function inspectSongCoverFields(
  song: { artwork_url?: string | null; cover_url?: string | null } | null | undefined
): SongCoverInspectionResult {
  const rawArtworkUrl = String(song?.artwork_url || '').trim();
  const rawCoverUrl = String(song?.cover_url || '').trim();

  if (hasValidRealCoverUrl(rawArtworkUrl)) {
    return {
      hasValidCover: true,
      validCoverUrl: rawArtworkUrl,
      status: 'valid',
      rawArtworkUrl,
      rawCoverUrl,
      reason: 'Genuine artwork found in artwork_url.',
    };
  }
  if (hasValidRealCoverUrl(rawCoverUrl)) {
    return {
      hasValidCover: true,
      validCoverUrl: rawCoverUrl,
      status: 'valid',
      rawArtworkUrl,
      rawCoverUrl,
      reason: 'Genuine artwork found in cover_url.',
    };
  }

  const candidates = [rawArtworkUrl, rawCoverUrl].filter(Boolean);
  if (candidates.length === 0) {
    return {
      hasValidCover: false,
      validCoverUrl: null,
      status: 'missing',
      rawArtworkUrl,
      rawCoverUrl,
      reason: 'No cover artwork URL stored.',
    };
  }

  if (candidates.some((u) => /^data:image\/svg\+xml/i.test(u))) {
    return {
      hasValidCover: false,
      validCoverUrl: null,
      status: 'missing',
      rawArtworkUrl,
      rawCoverUrl,
      reason: 'Uses procedural SVG placeholder instead of real artwork.',
    };
  }

  if (candidates.some((u) => isKnownFallbackCoverUrl(u))) {
    return {
      hasValidCover: false,
      validCoverUrl: null,
      status: 'fallback',
      rawArtworkUrl,
      rawCoverUrl,
      reason: 'Uses a known JTEC app icon or default fallback image instead of genuine song artwork.',
    };
  }

  return {
    hasValidCover: false,
    validCoverUrl: null,
    status: 'invalid',
    rawArtworkUrl,
    rawCoverUrl,
    reason: 'Cover URL is neither HTTP(S) nor a valid raster image data URI.',
  };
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
  characterHint?: string;
  excludeCharacters?: string[];
  analysisSource?: ArtworkAnalysisSource;
  audioSummary?: string;
  audioEnergy?: 'low' | 'medium' | 'high';
  audioBrightness?: 'dark' | 'balanced' | 'bright';
}

export interface ResolvedTrackIdentity {
  cleanTitle: string;
  cleanArtist: string;
  genre: string;
  mood: string;
  moodTag: ArtworkMoodTag;
  atmosphere: string;
  palette: string;
  character: string;
  characterVisual: string;
  expression: string;
  pose: string;
  setting: string;
  styleLabel: string;
  analysisSource: ArtworkAnalysisSource;
  analysisSummary: string;
}

export interface NarutoCharacterProfile {
  name: string;
  visual: string;
  moodTags: ArtworkMoodTag[];
  expressions: string[];
  poses: string[];
  scenes: string[];
}

export const NARUTO_CHARACTER_PROFILES: readonly NarutoCharacterProfile[] = [
  {
    name: 'Naruto Uzumaki',
    visual: 'spiky golden-blond spiky-haired shinobi youth in black and orange high-collar ninja jacket with blue headband and glowing warm amber aura',
    moodTags: ['energetic', 'inspirational', 'peaceful'],
    expressions: ['determined fiery grin', 'warm hopeful smile looking toward the sunrise', 'focused resolute eyes glowing with resolve'],
    poses: ['dynamic mid-air lunge trailing golden wind swirls', 'confident standing portrait atop ancient cliff monument', 'relaxed back-turned glance over shoulder as wind lifts cloak'],
    scenes: ['sun-drenched hidden leaf village rooftops at golden hour', 'misty mountain ridge overlooking glowing sea of clouds', 'shimmering waterfall valley lit by warm dusk rays'],
  },
  {
    name: 'Sasuke Uchiha',
    visual: 'dark-haired lone shinobi swordsman in crisp indigo-and-white open collar cloak with purple rope belt and sleek katana hilt',
    moodTags: ['dark', 'sad', 'energetic'],
    expressions: ['stoic intense side-glance', 'brooding reflective gaze through falling rain', 'sharp fearless focus framed by crackling blue sparks'],
    poses: ['calm crouch on rain-slicked torii beam gripping katana', 'three-quarter silhouette walking through misty corridor', 'dramatic close portrait lit by electric cobalt rim light'],
    scenes: ['stormy midnight stone bridge crackling with distant lightning', 'ancient moonlit shrine courtyard drifting with ash and embers', 'dark rain-soaked bamboo avenue reflecting blue moonlight'],
  },
  {
    name: 'Itachi Uchiha',
    visual: 'serene raven-haired shinobi wanderer in flowing obsidian cloak lined with faint crimson cloud motifs, calm piercing gaze and low tied ponytail',
    moodTags: ['sad', 'dark', 'peaceful'],
    expressions: ['bittersweet tranquil gaze', 'quiet contemplative half-profile', 'solemn compassionate eyes shadowed by moonlight'],
    poses: ['still silhouette perched atop wooden power pole beneath full moon', 'gentle side-profile standing calmly as black feathers swirl around cloak', 'atmospheric medium portrait turning slightly into drifting mist'],
    scenes: ['giant luminous crimson-tinted full moon over quiet tile rooftops', 'twilight cedar forest filled with drifting obsidian crows and embers', 'rain-softened lantern pathway leading into indigo fog'],
  },
  {
    name: 'Kakashi Hatake',
    visual: 'silver-haired laid-back shinobi mentor wearing dark green tactical vest, tilted metal headband, and fabric lower-face mask',
    moodTags: ['romantic', 'peaceful', 'sad'],
    expressions: ['relaxed crinkled-eye smile', 'quiet thoughtful glance at the horizon', 'sharp vigilant gaze through swirling mist'],
    poses: ['casual lean against weathered stone rail holding a small pocketbook', 'balanced standing stance on mossy cedar branch', 'intimate portrait framed by warm twilight lantern bokeh'],
    scenes: ['quiet cherry-blossom cliff overlooking misty pine valley', 'foggy stone memorial clearing under soft dawn rays', 'dusk rooftop balcony illuminated by warm paper lanterns'],
  },
  {
    name: 'Minato Namikaze',
    visual: 'bright-haired swift shinobi hero in billowing white flame-hemmed haori cloak over blue tactical gear, carrying a gleaming three-pronged kunai',
    moodTags: ['inspirational', 'romantic', 'energetic'],
    expressions: ['gentle confident smile', 'calm protective gaze in warm breeze', 'fierce lightning-fast focus'],
    poses: ['heroic mid-stride stance with flowing white cloak billowing wide', 'graceful rooftop landing trailing golden spark ribbons', 'warm side-profile gazing across sunset valley'],
    scenes: ['amber sunset canyon streaked with golden wind flashes', 'high cliff overlooking glowing village lanterns at twilight', 'bright storm-breaking sky filled with radiant gold rays'],
  },
  {
    name: 'Hinata Hyuga',
    visual: 'graceful indigo-haired kunoichi with gentle pale lavender eyes, wearing a lavender-and-cream hooded ninja jacket and flowing dark hair',
    moodTags: ['romantic', 'peaceful', 'inspirational'],
    expressions: ['tender shy smile beneath drifting blossoms', 'serene hopeful gaze illuminated by moonlight', 'quiet determined resolve with soft aura'],
    poses: ['delicate portrait catching glowing cherry blossom petals in open hands', 'graceful martial stance surrounded by soft pale-blue wind rings', 'peaceful side-profile sitting beside reflective mirror lake'],
    scenes: ['moonlit sakura garden shimmering with floating lanterns', 'tranquil wooden veranda beside still indigo water at dusk', 'dreamy twilight meadow glowing with gentle fireflies'],
  },
  {
    name: 'Gaara',
    visual: 'auburn-haired desert shinobi guardian in deep crimson cloak carrying a carved sandstone gourd across his back, intense sea-green eyes',
    moodTags: ['sad', 'peaceful', 'dark'],
    expressions: ['quiet solitary calm', 'fierce unwavering determination', 'soft reflective look toward open night sky'],
    poses: ['regal silhouette standing atop swirling golden sand dunes', 'medium portrait framed by drifting desert dust catching sunset light', 'calm crossed-arm stance watching crescent moon rise'],
    scenes: ['vast wind-sculpted desert canyon under violet starry sky', 'amber sandstorm citadel bathed in warm sunset glow', 'high sandstone parapet overlooking illuminated oasis town'],
  },
  {
    name: 'Jiraiya',
    visual: 'boisterous wild white-haired sage shinobi with twin crimson cheek markings, red sleeveless haori coat, and large rolled parchment scroll on his back',
    moodTags: ['inspirational', 'peaceful', 'romantic'],
    expressions: ['hearty charismatic grin', 'wise nostalgic gaze toward sunset', 'spirited playful confidence'],
    poses: ['relaxed seat on lantern-lit wooden ledge writing in a scroll', 'dynamic sage stance framed by billowing white hair and mist', 'heroic back silhouette gazing over misty mountain peaks'],
    scenes: ['steaming bamboo hot-spring village glowing with amber dusk', 'ancient mossy mountain temple shrouded in golden clouds', 'sunset highway bridge bordered by fluttering crimson banners'],
  },
  {
    name: 'Pain (Nagato)',
    visual: 'copper-haired austere shinobi leader with subtle metallic studs, dark high-collared obsidian cloak drifting in relentless silver rain, glowing ringed eyes',
    moodTags: ['dark', 'sad'],
    expressions: ['stoic solemn stillness', 'piercing dramatic intensity', 'distant sorrowful calm'],
    poses: ['levitating silhouette silhouetted against stormy towering skyline', 'three-quarter rain-soaked portrait looking downward from high ledge', 'dramatic wide shot overlooking industrial mist towers'],
    scenes: ['rain-drenched steel-and-stone futurist pagoda skyline at midnight', 'towering storm clouds pierced by cold slate lightning rays', 'elevated gargoyle ledge reflecting neon twilight mist'],
  },
  {
    name: 'Shikamaru Nara',
    visual: 'laid-back pineapple-ponytail shinobi strategist in dark olive tactical vest, resting quietly with sharp intelligent eyes',
    moodTags: ['peaceful', 'romantic'],
    expressions: ['calm half-smiling smirk', 'thoughtful relaxed gaze at drifting clouds', 'composed tactical concentration'],
    poses: ['leaning comfortably on grassy hillside watching twilight sky', 'seated cross-legged beside glowing lanterns and wooden board game', 'quiet rooftop silhouette bathed in afternoon breeze'],
    scenes: ['sweeping green hilltop overlooking sunset clouds and village lights', 'cozy twilight courtyard framed by hanging warm lanterns', 'autumn forest clearing carpeted in crimson maple leaves'],
  },
  {
    name: 'Tsunade',
    visual: 'commanding blonde kunoichi leader in sage-green haori jacket over crisp cream wrap, warm amber eyes and small violet diamond forehead mark',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: ['warm fearless smile', 'composed regal determination', 'reflective evening calm'],
    poses: ['confident balcony portrait overlooking glowing village at dusk', 'graceful standing stance with silk haori catching evening breeze', 'dynamic sunlit close-up with radiant gold highlights'],
    scenes: ['high wooden terrace overlooking warm lantern-lit skyline', 'golden hour blossom courtyard with drifting petals', 'majestic mountain pagoda balcony under starry dusk sky'],
  },
  {
    name: 'Sakura Haruno',
    visual: 'rose-pink-haired kunoichi warrior in crimson sleeveless tunic and white gloves, bright emerald eyes glowing with vitality and warmth',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: ['radiant confident smile', 'gentle emotional twilight glance', 'determined fierce focus'],
    poses: ['expressive portrait framed by swirling pink cherry blossoms', 'kinetic balanced landing trailing glowing jade light', 'quiet side-profile holding warm glowing lantern at dusk'],
    scenes: ['blooming spring avenue bathed in rose-gold sunset light', 'misty stone garden reflecting sakura canopies in water', 'vibrant evening festival bridge glowing with soft coral lanterns'],
  },
  {
    name: 'Killer Bee',
    visual: 'energetic braided-hair shinobi rapper wearing tinted round shades, crisp white scarf, dark sunglasses, and shoulder blades slung across his back',
    moodTags: ['energetic', 'inspirational'],
    expressions: ['joyful hyped grin', 'bold rhythmic swagger', 'cool relaxed vibe nodding to the beat'],
    poses: ['dynamic rhythmic stance with flowing scarf and ink-wave trails', 'bold low-angle portrait framed by neon sound-wave brushstrokes', 'vibrant mid-stride pose clutching scrolled lyric notebook'],
    scenes: ['electrifying cloud-peak canyon glowing with tangerine sunset and cyan lightning', 'vibrant rain-slicked pagoda street bursting with warm festival neon', 'dramatic misty mountain amphitheater swept by golden sound ripples'],
  },
  {
    name: 'Rock Lee',
    visual: 'earnest bowl-cut martial artist shinobi in emerald training jumpsuit, crisp white ankle wraps, bushy brows, and fiery orange scarf',
    moodTags: ['inspirational', 'energetic'],
    expressions: ['passionate unstoppable grin', 'focused intense martial determination', 'warm earnest smile under bright sky'],
    poses: ['explosive high-kick silhouette bursting with wind pressure rings', 'disciplined warm-up stance atop dawn training ground', 'dynamic forward sprint kicking up glowing leaf swirls'],
    scenes: ['radiant sunrise clearing ringed by towering ancient cedars', 'dusty golden-hour mountain path drifting with autumn leaves', 'misty waterfall training basin sparkling with morning spray'],
  },
  {
    name: 'Obito Uchiha',
    visual: 'masked enigmatic shinobi wanderer holding cracked ceramic half-mask beside dark spiky hair and billowing navy cloak',
    moodTags: ['sad', 'dark', 'romantic'],
    expressions: ['haunted bittersweet gaze', 'quiet reflective solitude', 'intense brooding resolve'],
    poses: ['dramatic twilight silhouette standing in swirling dark petals', 'three-quarter profile glancing back toward distant sunset horizon', 'contemplative portrait amid drifting embers and blue rain'],
    scenes: ['shattered dusk cliff overlooking glowing crimson twilight clouds', 'quiet rain-swept stone path fading into deep violet mist', 'dramatic canyon bathed in split sunset gold and midnight blue'],
  },
  {
    name: 'Madara Uchiha',
    visual: 'imposing long-haired legendary shinobi in layered crimson lacquered armor plates and billowing indigo scarf, fierce commanding presence',
    moodTags: ['dark', 'energetic'],
    expressions: ['imperious calm confidence', 'dramatic blazing intensity', 'cool aloof stare over battlefield mist'],
    poses: ['epic wide portrait standing atop jagged cliff overlooking storm horizon', 'dynamic flowing hair framed by swirling crimson embers', 'majestic side-profile lit by burning orange moonlight'],
    scenes: ['colossal volcanic ridge lit by giant twilight moon and embers', 'ancient fog-choked valley framed by twin colossal stone statues', 'storm-torn crimson dusk sky reflecting off dark obsidian rock'],
  },
];

export const NARUTO_CHARACTER_NAMES: readonly string[] = NARUTO_CHARACTER_PROFILES.map((c) => c.name);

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

const LIGHTING_AND_MOODS: Array<{
  tag: ArtworkMoodTag;
  match: RegExp;
  mood: string;
  atmosphere: string;
  palette: string;
}> = [
  {
    tag: 'inspirational',
    match: /\b(rise|hope|dream\s*big|victory|believe|courage|dawn|sunrise|champion|never\s*give\s*up|glory|inspire|inspirational|determination|overcome|hero|wings|shine)\b/i,
    mood: 'Sunrise Determination',
    atmosphere: 'uplifting golden sunrise breaking through storm clouds, hopeful wind currents and radiant horizon light',
    palette: 'radiant sunrise gold, warm amber, sky cerulean, crisp ivory highlights',
  },
  {
    tag: 'sad',
    match: /\b(sad|heartbreak|broken\s*heart|tears|lonely|loneliness|broken|alone|memory|sorry|goodbye|cry|hurt|missing\s*you|miss\s*you|pain|regret|rain)\b/i,
    mood: 'Rainy Heartbreak',
    atmosphere: 'emotional rainfall reflections, quiet solitude, windswept cloak and glistening silver droplets',
    palette: 'stormy slate blue, cold silver rain, muted indigo, subtle pale ember accent',
  },
  {
    tag: 'dark',
    match: /\b(dark|shadow|ghost|drill|revenge|demon|curse|midnight\s*storm|thunder|villain|abyss|mysterious|danger|blood|ash|eclipse|void)\b/i,
    mood: 'Shadowed Intensity',
    atmosphere: 'mysterious dramatic chiaroscuro rim lighting, swirling embers, heavy mist and towering silhouettes',
    palette: 'obsidian black, crimson ember glow, deep violet mist, steel silver highlights',
  },
  {
    tag: 'peaceful',
    match: /\b(nasheed|spiritual|prayer|quran|devotion|peace|peaceful|dua|dhikr|sabr|hymn|acoustic|faith|ramadan|calm|serenity|meditat\w*|gentle|nature)\b/i,
    mood: 'Peaceful Serenity',
    atmosphere: 'calm nature stillness, gentle moonlight or morning rays, drifting golden dust motes and soft breeze',
    palette: 'deep midnight indigo, soft crescent silver, antique warm gold, serene sage green',
  },
  {
    tag: 'romantic',
    match: /\b(love|romance|romantic|affection|chill|r&b|soul|heart|slow|night|midnight|dream|velvet|lofi|sleep|soft|sweet|baby|kiss|forever|yours)\b/i,
    mood: 'Romantic Twilight',
    atmosphere: 'warm affectionate twilight scenery, glowing lantern bokeh, drifting cherry blossoms in soft breeze',
    palette: 'velvet plum, dusky rose-coral, twilight teal, warm amber lantern glow',
  },
  {
    tag: 'energetic',
    match: /\b(afrobeat|afro|amapiano|lagos|party|dance|groove|hype|energy|energetic|power|powerful|vibe|bass|trap|hip\s*hop|drum|festival|fire|fast|run|beat|action)\b/i,
    mood: 'Electric Action Energy',
    atmosphere: 'powerful dynamic kinetic energy, glowing ink-brush motion trails and explosive wind shockwaves',
    palette: 'electric cyan, sunset tangerine, royal violet, deep obsidian shadows',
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
    input.audioSummary || '',
    input.catalog,
  ].join(' ');

  let moodProfile = LIGHTING_AND_MOODS.find((m) => m.tag === 'peaceful')!;
  let matched = false;
  for (const candidate of LIGHTING_AND_MOODS) {
    if (candidate.match.test(combinedText)) {
      moodProfile = candidate;
      matched = true;
      break;
    }
  }
  if (!matched) {
    if (input.audioEnergy === 'high') {
      moodProfile = LIGHTING_AND_MOODS.find((m) => m.tag === 'energetic')!;
    } else if (input.audioBrightness === 'dark' && input.audioEnergy === 'low') {
      moodProfile = LIGHTING_AND_MOODS.find((m) => m.tag === 'sad')!;
    } else {
      const defaultTag: ArtworkMoodTag =
        input.catalog === 'nasheed'
          ? 'peaceful'
          : input.catalog === 'love_chill'
          ? 'romantic'
          : 'energetic';
      moodProfile = LIGHTING_AND_MOODS.find((m) => m.tag === defaultTag) || LIGHTING_AND_MOODS[0];
    }
  }

  const mood = String(input.geminiMood || input.mood || '').trim() || moodProfile.mood;
  const seed = stableHashInt(`${input.catalog}:${cleanTitle}:${cleanArtist}:${genre}:${mood}`);

  // Select diverse Naruto Shippuden-inspired character matching song mood and avoiding repeats
  let chosenProfile: NarutoCharacterProfile | undefined;
  const hintClean = String(input.characterHint || '').trim().toLowerCase();
  if (hintClean && hintClean !== 'auto') {
    chosenProfile = NARUTO_CHARACTER_PROFILES.find(
      (p) => p.name.toLowerCase() === hintClean || p.name.toLowerCase().includes(hintClean)
    );
  }

  if (!chosenProfile) {
    const moodMatches = NARUTO_CHARACTER_PROFILES.filter((p) => p.moodTags.includes(moodProfile.tag));
    const pool = moodMatches.length > 0 ? moodMatches : [...NARUTO_CHARACTER_PROFILES];
    const excluded = new Set((input.excludeCharacters || []).map((c) => c.trim().toLowerCase()));
    const freshPool = pool.filter((p) => !excluded.has(p.name.toLowerCase()));
    const activePool = freshPool.length > 0 ? freshPool : pool;
    chosenProfile = activePool[seed % activePool.length];
  }

  const expression = chosenProfile.expressions[(seed >>> 4) % chosenProfile.expressions.length];
  const pose = chosenProfile.poses[(seed >>> 7) % chosenProfile.poses.length];
  const setting = chosenProfile.scenes[(seed >>> 10) % chosenProfile.scenes.length];

  const analysisSource: ArtworkAnalysisSource =
    input.analysisSource === 'metadata_plus_audio_sample' || Boolean(input.audioSummary)
      ? 'metadata_plus_audio_sample'
      : 'metadata';
  const analysisSummary =
    analysisSource === 'metadata_plus_audio_sample' && input.audioSummary
      ? `Metadata + bounded audio sample (${input.audioSummary})`
      : 'Metadata inference only (audio waveform unavailable)';

  const atmosphereParts = [moodProfile.atmosphere];
  if (input.geminiTheme) atmosphereParts.push(input.geminiTheme);
  if (input.audioSummary) atmosphereParts.push(`audio feel: ${input.audioSummary}`);

  return {
    cleanTitle,
    cleanArtist,
    genre,
    mood,
    moodTag: moodProfile.tag,
    atmosphere: atmosphereParts.join(', '),
    palette: moodProfile.palette,
    character: chosenProfile.name,
    characterVisual: chosenProfile.visual,
    expression,
    pose,
    setting,
    styleLabel: 'Naruto Shippuden-inspired anime',
    analysisSource,
    analysisSummary,
  };
}

/**
 * Generates a distinct Naruto Shippuden-inspired anime 1:1 square cover prompt tailored
 * to the song's title, artist, genre, mood, and chosen character.
 * Avoids copyrighted logos, existing album covers, movie screenshots, text, and watermarks.
 */
export function buildNinjaAnimeCoverPrompt(
  identity: ResolvedTrackIdentity,
  variationSeed?: string | number
): { prompt: string; negativeGuard: string; numericSeed: number } {
  const seedMaterial = `${identity.character}|${identity.cleanTitle}|${identity.cleanArtist}|${identity.genre}|${identity.mood}|${variationSeed ?? 1}`;
  const numericSeed = (stableHashInt(seedMaterial) % 2147483000) + 1;

  const negativeGuard =
    'no copyrighted logos, no franchise title logos, no existing album covers, no copied movie screenshots, no official anime promo posters, no text, no letters, no watermark, no signature, no typography';

  const prompt = [
    `Original Naruto Shippuden-inspired 2D anime album cover illustration in 1:1 square format crafted uniquely for the ${identity.genre} track vibe (${identity.mood}).`,
    `Character & Direction: ${identity.character} — ${identity.characterVisual}. Expression & emotion: ${identity.expression}.`,
    `Pose & Composition: ${identity.pose}, distinctive framing and unique facial angle tailored for mobile thumbnail legibility (do not repeat generic front-facing portraits).`,
    `Scene & Environment: ${identity.setting}, expressive cel-shading and richly painted anime sky.`,
    `Lighting & Color Harmony: ${identity.atmosphere}; palette of ${identity.palette}.`,
    `Art Quality: crisp hand-drawn Shippuden-era linework blended with atmospheric painterly depth, dramatic rim lighting, dynamic wind/particle storytelling.`,
    `Strict Constraints: ${negativeGuard}.`,
  ].join(' ');

  return { prompt, negativeGuard, numericSeed };
}

/**
 * Encodes rich gallery & review metadata inside the existing `ai_artwork_jobs.prompt_summary`
 * text column so NO new Supabase SQL migration is needed.
 */
export function encodeArtworkJobMeta(meta: ArtworkJobMeta): string {
  return JSON.stringify({
    v: 2,
    summary: String(meta.summary || '').slice(0, 180),
    character: String(meta.character || '').slice(0, 80),
    style: String(meta.style || 'Naruto Shippuden-inspired anime').slice(0, 80),
    expression: String(meta.expression || '').slice(0, 140),
    pose: String(meta.pose || '').slice(0, 180),
    scene: String(meta.scene || '').slice(0, 180),
    prompt: String(meta.prompt || '').slice(0, 1400),
    reviewStatus: meta.reviewStatus,
    applied: Boolean(meta.applied),
    appliedAt: meta.appliedAt || null,
    reviewedAt: meta.reviewedAt || null,
    reviewNote: meta.reviewNote ? String(meta.reviewNote).slice(0, 240) : null,
    previousCoverUrl: meta.previousCoverUrl || null,
    autoApplied: Boolean(meta.autoApplied),
    ...(meta.analysisSource ? { analysisSource: meta.analysisSource } : {}),
    ...(meta.analysisSummary ? { analysisSummary: String(meta.analysisSummary).slice(0, 220) } : {}),
  });
}

/**
 * Safely parses `prompt_summary` whether it holds the v2 JSON metadata envelope
 * or a legacy plain-text summary (e.g. "Afrobeat · Electric Kinetic Groove").
 */
export function parseArtworkJobMeta(
  rawPromptSummary: string | null | undefined,
  jobStatus: string,
  hasGeneratedCover: boolean,
  fallbackGenre?: string | null,
  fallbackMood?: string | null
): ArtworkJobMeta {
  const raw = String(rawPromptSummary || '').trim();
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.v === 2) {
        const rs: ArtworkReviewStatus =
          parsed.reviewStatus === 'pending_review' ||
          parsed.reviewStatus === 'approved' ||
          parsed.reviewStatus === 'rejected' ||
          parsed.reviewStatus === 'applied'
            ? parsed.reviewStatus
            : hasGeneratedCover && jobStatus === 'completed'
            ? 'applied'
            : 'pending_review';
        const analysisSource: ArtworkAnalysisSource | undefined =
          parsed.analysisSource === 'metadata_plus_audio_sample' || parsed.analysisSource === 'metadata'
            ? parsed.analysisSource
            : undefined;
        return {
          v: 2,
          summary: String(parsed.summary || '').trim(),
          character: String(parsed.character || '').trim(),
          style: String(parsed.style || 'Naruto Shippuden-inspired anime').trim(),
          expression: String(parsed.expression || '').trim(),
          pose: String(parsed.pose || '').trim(),
          scene: String(parsed.scene || '').trim(),
          prompt: String(parsed.prompt || '').trim(),
          reviewStatus: rs,
          applied: Boolean(parsed.applied),
          appliedAt: typeof parsed.appliedAt === 'string' ? parsed.appliedAt : null,
          reviewedAt: typeof parsed.reviewedAt === 'string' ? parsed.reviewedAt : null,
          reviewNote: typeof parsed.reviewNote === 'string' ? parsed.reviewNote : null,
          previousCoverUrl: typeof parsed.previousCoverUrl === 'string' ? parsed.previousCoverUrl : null,
          autoApplied: Boolean(parsed.autoApplied),
          analysisSource,
          analysisSummary: typeof parsed.analysisSummary === 'string' ? parsed.analysisSummary : null,
        };
      }
    } catch {
      // Fall through to legacy summary interpretation
    }
  }

  const fallbackSummary =
    raw || [fallbackGenre, fallbackMood].filter(Boolean).join(' · ') || 'Anime Cover';
  const legacyApplied = jobStatus === 'completed' && hasGeneratedCover;
  return {
    v: 2,
    summary: fallbackSummary,
    character: '',
    style: 'Anime cover',
    expression: '',
    pose: '',
    scene: '',
    prompt: '',
    reviewStatus: legacyApplied ? 'applied' : 'pending_review',
    applied: legacyApplied,
    appliedAt: null,
    reviewedAt: null,
    reviewNote: null,
    previousCoverUrl: null,
    autoApplied: legacyApplied,
  };
}

/**
 * Computes accurate daily and lifetime artwork statistics from job rows.
 * Never counts failed jobs or skipped duplicate jobs as successful generations.
 */
export function computeArtworkDailyStats(
  jobs: ReadonlyArray<{
    status: string;
    target_project: string;
    song_id: string;
    generated_cover_path?: string | null;
    generated_cover_url?: string | null;
    prompt_summary?: string | null;
    analyzed_genre?: string | null;
    analyzed_mood?: string | null;
    completed_at?: string | null;
  }>,
  nowMs = Date.now()
): ArtworkDailyStats {
  const now = new Date(nowMs);
  const utcDayPrefix = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(
    now.getUTCDate()
  ).padStart(2, '0')}`;

  const seenGeneratedTotal = new Set<string>();
  const seenGeneratedToday = new Set<string>();
  let pendingReview = 0;
  let applied = 0;
  let failed = 0;
  let rejected = 0;
  let pending = 0;
  let processing = 0;
  let retryWait = 0;

  for (const job of jobs) {
    const status = String(job.status || '');
    if (status === 'pending') {
      pending += 1;
      continue;
    }
    if (status === 'analyzing' || status === 'generating' || status === 'saving') {
      processing += 1;
      continue;
    }
    if (status === 'retry_wait') {
      retryWait += 1;
      continue;
    }
    if (status === 'failed') {
      failed += 1;
      continue;
    }
    if (status !== 'completed') {
      continue;
    }

    const coverUrl = String(job.generated_cover_url || '').trim();
    const coverPath = String(job.generated_cover_path || '').trim();
    // Skip no-op completion rows where no new cover was actually generated
    if (!coverPath || !hasValidRealCoverUrl(coverUrl)) {
      continue;
    }

    const dedupeKey = `${job.target_project}:${job.song_id}:${coverPath}`;
    if (seenGeneratedTotal.has(dedupeKey)) {
      continue;
    }
    seenGeneratedTotal.add(dedupeKey);

    if (job.completed_at && String(job.completed_at).startsWith(utcDayPrefix)) {
      seenGeneratedToday.add(dedupeKey);
    }

    const meta = parseArtworkJobMeta(
      job.prompt_summary,
      status,
      true,
      job.analyzed_genre,
      job.analyzed_mood
    );

    if (meta.reviewStatus === 'rejected') {
      rejected += 1;
    } else if (meta.applied || meta.reviewStatus === 'applied' || meta.reviewStatus === 'approved') {
      applied += 1;
    } else {
      pendingReview += 1;
    }
  }

  return {
    generatedToday: seenGeneratedToday.size,
    pendingReview,
    applied,
    failed,
    totalGenerated: seenGeneratedTotal.size,
    rejected,
    pending,
    processing,
    retryWait,
  };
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
 * and safe size boundaries (512 bytes .. 6 MB) before writing to Supabase Storage.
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
