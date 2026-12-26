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

export type CharacterResearchStatus =
  | 'idle'
  | 'RESEARCHING'
  | 'CHARACTER_VERIFIED'
  | 'GENERATING'
  | 'UPLOADING'
  | 'COMPLETED'
  | 'RESEARCH_FAILED'
  | 'GENERATION_FAILED'
  | 'UPLOAD_FAILED';

export type CharacterResearchTrustTier = 'official' | 'database' | 'encyclopedia';

export interface CharacterResearchSource {
  title: string;
  url: string;
  domain?: string;
  trustTier: CharacterResearchTrustTier;
}

export interface CharacterResearchRecord {
  character: string;
  verified: boolean;
  faceStructure: string;
  hairstyleAndColor: string;
  eyes: string;
  clothingAndAccessories: string;
  distinctiveMarkings: string;
  specificDetails: string;
  visualSummary: string;
  sources: CharacterResearchSource[];
  researchMethod: 'gemini_google_search' | 'reference_web_lookup';
  researchedAt: string;
  cached?: boolean;
}

export function resolveResearchDisplayLabel(status?: CharacterResearchStatus | string | null): string {
  switch (status) {
    case 'RESEARCHING':
      return 'RESEARCHING';
    case 'CHARACTER_VERIFIED':
      return 'CHARACTER VERIFIED';
    case 'GENERATING':
      return 'GENERATING';
    case 'UPLOADING':
      return 'UPLOADING';
    case 'COMPLETED':
      return 'COMPLETED';
    case 'RESEARCH_FAILED':
      return 'RESEARCH FAILED';
    case 'GENERATION_FAILED':
      return 'GENERATION FAILED';
    case 'UPLOAD_FAILED':
      return 'UPLOAD FAILED';
    default:
      return '';
  }
}

export function inferCharacterSourceTrustTier(rawUrl: string): CharacterResearchTrustTier {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes('naruto-official.com') || host.includes('viz.com') || host.includes('shonenjump.com') || host.includes('tv-tokyo.co.jp')) {
      return 'official';
    }
    if (host.includes('naruto.fandom.com') || host.includes('myanimelist.net') || host.includes('anilist.co') || host.includes('anime-planet.com')) {
      return 'database';
    }
    return 'encyclopedia';
  } catch {
    return 'encyclopedia';
  }
}

export function buildVisualCharacterDescriptionFromResearch(record: Pick<
  CharacterResearchRecord,
  | 'character'
  | 'faceStructure'
  | 'hairstyleAndColor'
  | 'eyes'
  | 'clothingAndAccessories'
  | 'distinctiveMarkings'
  | 'specificDetails'
  | 'visualSummary'
>): string {
  const parts: string[] = [];
  if (record.faceStructure?.trim()) parts.push(`Face: ${record.faceStructure.trim()}`);
  if (record.hairstyleAndColor?.trim()) parts.push(`Hair: ${record.hairstyleAndColor.trim()}`);
  if (record.eyes?.trim()) parts.push(`Eyes: ${record.eyes.trim()}`);
  if (record.distinctiveMarkings?.trim()) parts.push(`Markings: ${record.distinctiveMarkings.trim()}`);
  if (record.clothingAndAccessories?.trim()) parts.push(`Outfit & accessories: ${record.clothingAndAccessories.trim()}`);
  if (record.specificDetails?.trim()) parts.push(`Key visual details: ${record.specificDetails.trim()}`);
  if (parts.length > 0) {
    return `${record.character} (verified Naruto Shippuden appearance) — ${parts.join('; ')}`;
  }
  return record.visualSummary?.trim()
    ? `${record.character} (verified Naruto Shippuden appearance) — ${record.visualSummary.trim()}`
    : '';
}

export type ArtworkScenarioType =
  | 'action'
  | 'emotional'
  | 'peaceful'
  | 'dramatic'
  | 'interaction';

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
  researchStatus?: CharacterResearchStatus;
  researchVerified?: boolean;
  researchSummary?: string | null;
  researchSources?: CharacterResearchSource[];
  researchMethod?: string | null;
  researchCached?: boolean;
  researchedAt?: string | null;
  researchError?: string | null;
  scenarioType?: ArtworkScenarioType;
  lighting?: string;
  composition?: string;
  cameraAngle?: string;
  generationSeed?: number;
  promptSignature?: string;
  imageHash?: string;
  bodySignature?: string;
  reusedFromJobId?: string | null;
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
  songId?: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  mood?: string;
  lyrics?: string;
  fileName?: string;
  musicBrainzGenre?: string;
  geminiGenre?: string;
  geminiMood?: string;
  geminiTheme?: string;
  characterHint?: string;
  excludeCharacters?: string[];
  characterCounts?: Record<string, number>;
  recentScenes?: string[];
  avoidScenes?: string[];
  avoidPoses?: string[];
  avoidExpressions?: string[];
  avoidCameraAngles?: string[];
  avoidLightings?: string[];
  avoidCompositions?: string[];
  avoidScenarios?: ArtworkScenarioType[];
  avoidPromptSignatures?: string[];
  variationSeed?: string | number;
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
  scenarioType: ArtworkScenarioType;
  atmosphere: string;
  palette: string;
  lighting: string;
  composition: string;
  character: string;
  characterVisual: string;
  signatureProps: string;
  expression: string;
  pose: string;
  setting: string;
  cameraAngle: string;
  styleLabel: string;
  analysisSource: ArtworkAnalysisSource;
  analysisSummary: string;
  usedLyrics: boolean;
  generationSeed: number;
  promptSignature: string;
  researchedCharacterDescription?: string;
}

export interface NarutoCharacterProfile {
  name: string;
  visual: string;
  signatureProps: string;
  moodTags: ArtworkMoodTag[];
  expressions: string[];
  poses: string[];
  scenes: string[];
  cameraAngles: string[];
}

export const NARUTO_CHARACTER_PROFILES: readonly NarutoCharacterProfile[] = [
  {
    name: 'Naruto Uzumaki',
    visual: 'Naruto Uzumaki (teenage Shippuden shinobi, age 16–17), bright golden-yellow spiky hair jutting in sharp tufts, vivid cerulean-blue eyes, three distinct black whisker marks across each tanned cheek, navy-blue metal Konoha leaf forehead protector headband tied around his forehead with trailing cloth ribbons, orange-and-black high-collar Shippuden tracksuit jacket with black shoulders and red Uzumaki spiral emblem on the back, matching orange shinobi pants, white calf bandages, dark blue open-toe shinobi sandals',
    signatureProps: 'swirling bright sky-blue Rasengan chakra sphere in his palm or fluttering wind currents',
    moodTags: ['energetic', 'inspirational', 'peaceful'],
    expressions: [
      'determined fierce grin filled with unwavering willpower',
      'warm hopeful smile looking out toward the golden horizon',
      'focused resolute eyes shining with fierce inner strength',
      'quiet bittersweet reflection softened by evening rain on his cheek',
      'playful celebratory laugh beside glowing festival warmth',
      'serene calm gaze resting silently beneath drifting clouds',
    ],
    poses: [
      'standing heroically at the cliff edge with jacket fluttering in the wind and arms relaxed at his sides',
      'leaping forward dynamically through sunlit sky with one palm cradling a swirling blue chakra sphere',
      'glancing back over his shoulder in three-quarter view as breeze lifts his golden hair and headband tails',
      'seated thoughtfully on a weathered wooden swing beside a glowing twilight tree',
      'walking through warm bustling lantern light holding a steaming ramen bowl with relaxed stride',
      'kneeling briefly atop a mist-wrapped stone monument with one hand resting on his knee and eyes scanning the horizon',
    ],
    scenes: [
      'high rocky mountain ridge overlooking the sprawling Hidden Leaf Village rooftops, wooden watchtowers, and Hokage stone faces at golden sunrise',
      'sweeping Konoha canyon path beside towering ancient cedar trees and drifting morning clouds',
      'dramatic Valley of the End waterfall gorge drenched in warm sunset rays and rising mist',
      'quiet rain-speckled wooden village bridge glowing softly with amber lantern reflections across dark ripples',
      'warm evening Hidden Leaf Ichiraku street corner lined with drifting paper lanterns and friendly background silhouettes',
      'sunlit mossy forest clearing dappled with floating golden pollen beside a mirror-still alpine lake',
    ],
    cameraAngles: [
      'wide cinematic low-angle establishing shot with expansive sky',
      'dynamic three-quarter action framing with motion wind streaks',
      'heroic medium-wide film shot with layered foreground leaves and distant village depth',
      'intimate over-the-shoulder sunset medium shot with soft lantern foreground bokeh',
      'reflective symmetrical lakeside wide composition capturing crystal water reflections',
      'dramatic high-angle crane shot sweeping down over storm-lit canyon cliffs',
    ],
  },
  {
    name: 'Sasuke Uchiha',
    visual: 'Sasuke Uchiha (teenage Shippuden shinobi, age 16–17), jet-black raven spiky hair flaring backward in sharp duck-tail points with long straight bangs framing his pale sharp face, intense dark onyx or glowing crimson three-tomoe Sharingan eyes, crisp white short-sleeve kimono-style open-chest shirt exposing collarbone, dark navy hakama sash cloth over black trousers, thick braided purple rope belt tied around his waist, dark blue wrist forearm guards, black sandals',
    signatureProps: 'straight-bladed black-hilted Kusanagi katana and crackling blue-white lightning arcs (Chidori)',
    moodTags: ['dark', 'sad', 'energetic'],
    expressions: [
      'stoic cold side-glance filled with quiet intensity',
      'brooding emotional gaze softened by falling rain on his pale cheeks',
      'sharp fearless battle focus lit by crackling electric blue sparks',
    ],
    poses: [
      'poised crouch atop a wet wooden shrine torii beam gripping his straight katana hilt',
      'solitary three-quarter stance walking slowly through drifting rain and mist with cloak fluttering',
      'dramatic battle-ready lunge trailing crisp electric lightning bolts across his forearm',
    ],
    scenes: [
      'storm-swept midnight stone bridge over dark roaring water illuminated by distant cobalt lightning',
      'abandoned moonlit Uchiha stone shrine courtyard drifting with faint embers and silver fog',
      'rain-soaked ancient bamboo forest path glowing with cold sapphire moonlight reflections',
    ],
    cameraAngles: [
      'cinematic Dutch-angle medium-wide shot with dramatic rim lighting',
      'moody wide establishing frame emphasizing solitude and towering dark architecture',
      'intense over-the-shoulder profile with foreground rain streaks and shallow depth of field',
    ],
  },
  {
    name: 'Sakura Haruno',
    visual: 'Sakura Haruno (teenage Shippuden kunoichi, age 16–17), distinctive pastel bubblegum-pink chin-length bob hair with parted bangs curving softly around her face, vivid emerald-green eyes, slim athletic build, red cloth headband resting cleanly across her hair crown with metal Konoha leaf plate in front, crimson sleeveless qipao-inspired fitted tunic with white circular crest on the back over dark charcoal compression shorts, black elbow protectors, short black fingerless combat gloves, dark blue shinobi boots',
    signatureProps: 'delicate glowing emerald-green medical chakra mist around her palms or swirling pink sakura petals',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: [
      'radiant confident smile warmed by afternoon sunlight',
      'tender emotional twilight glance catching drifting pink petals',
      'fierce unwavering battle resolve with glowing green eyes',
    ],
    poses: [
      'graceful three-quarter standing frame beneath falling cherry blossom petals with one hand gently raised',
      'powerful dynamic mid-air descent gathering crisp green chakra glow around her gloved fist',
      'serene side-profile resting by a wooden bridge railing gazing at sunset reflections',
    ],
    scenes: [
      'blooming Hidden Leaf spring avenue framed by traditional timber houses and sweeping sakura canopies at rose-gold sunset',
      'tranquil mossy stone temple garden reflecting swirling pink blossoms across clear pond water',
      'warm twilight festival bridge lined with glowing coral paper lanterns above a calm river',
    ],
    cameraAngles: [
      'soft cinematic medium-wide film shot with foreground bokeh cherry blossom petals',
      'dynamic low-angle action shot capturing wind-swept hair and tunic movement',
      'poetic side-angle widescreen-style square composition with golden backlighting',
    ],
  },
  {
    name: 'Kakashi Hatake',
    visual: 'Kakashi Hatake (adult Shippuden elite jonin, age 29–30), gravity-defying spiky silver-white hair swept sharply upward and sideways, dark blue fabric face mask covering his entire lower face from nose bridge to chin, dark blue metal Konoha leaf headband worn tilted down over his left eye, calm sharp dark right eye, thin vertical scar across left brow when visible, dark green padded Konoha flak vest with chest scrolls over navy long-sleeve shinobi bodysuit, fingerless metal-plated gloves, leg weapon pouch',
    signatureProps: 'small worn orange pocket novel tucked in one hand or subtle pale silver-blue lightning sparks',
    moodTags: ['romantic', 'peaceful', 'sad'],
    expressions: [
      'relaxed warm crinkled-eye smile behind his dark face mask',
      'quiet contemplative gaze watching drifting leaves fall',
      'calm vigilant jonin focus peering through swirling mist',
    ],
    poses: [
      'standing casually with one hand in pocket beside a weathered wooden railing beneath falling autumn leaves',
      'leaning relaxed against a mossy stone pillar reading a small orange pocketbook while breeze ruffles his hair',
      'composed three-quarter stance poised on a thick tree branch overlooking misty forest rooftops',
    ],
    scenes: [
      'golden-amber autumn Konoha forest pathway carpeted with swirling crimson and orange maple leaves',
      'quiet misty stone memorial clearing beneath towering cedar trees under soft silver dawn rays',
      'warm dusk wooden rooftop balcony overlooking glowing paper lanterns across the Hidden Leaf Village',
    ],
    cameraAngles: [
      'cinematic eye-level medium-wide shot with foreground falling maple leaves',
      'atmospheric wide establishing frame framed by leaning tree trunks and warm shafts of sunlight',
      'intimate film-still side profile with soft warm lantern bokeh',
    ],
  },
  {
    name: 'Itachi Uchiha',
    visual: 'Itachi Uchiha (adult Shippuden rogue shinobi, age 21), long sleek jet-black hair tied back in a low loose ponytail with two distinctive center-parted strands framing his pale face and jawline, unmistakably deep diagonal tear-trough stress lines running downward from the inner corners under both eyes, piercing crimson-red three-tomoe Sharingan eyes, black high-collar Akatsuki cloak lined inside with deep scarlet fabric and bold flat red cloud patterns edged in white, Konoha metal headband with a deep horizontal scratch slashed across the leaf emblem, dark slate shinobi sandals',
    signatureProps: 'swirling obsidian black crows scattering feathers into the stormy air',
    moodTags: ['sad', 'dark', 'peaceful'],
    expressions: [
      'quiet sorrowful compassionate gaze softened beneath falling rain',
      'calm unreadable half-profile shadowed by cool moonlight',
      'solemn intense crimson-eyed focus peering straight through silver raindrops',
    ],
    poses: [
      'standing motionless beneath heavy pouring rain with high-collared cloak gently billowing and crows lifting from behind him',
      'still perched silhouette atop a wet wooden utility pole against a luminous giant full moon',
      'three-quarter side turn walking slowly down a misty lantern lane as black feathers drift across the frame',
    ],
    scenes: [
      'rain-drenched traditional Japanese tile rooftops under heavy slate storm clouds with glistening puddles and silver rain streaks',
      'ancient twilight cedar forest filled with drifting obsidian crows beneath an enormous pale crimson-tinted full moon',
      'quiet misty village lane at midnight reflecting faint warm lantern glows across dark wet flagstones',
    ],
    cameraAngles: [
      'dramatic cinematic medium-close film shot emphasizing his tear-trough facial lines and glowing crimson Sharingan in rain',
      'breathtaking wide moonlit silhouette framing against massive luminous moon',
      'atmospheric low-angle shot with drifting crow feathers sweeping past the foreground',
    ],
  },
  {
    name: 'Minato Namikaze',
    visual: 'Minato Namikaze (adult Fourth Hokage, age 24), bright golden-yellow spiky hair with two long straight cheek-length side bangs framing his youthful sharp jawline, clear piercing cerulean-blue eyes, calm heroic build, iconic billowing long white Fourth Hokage haori cloak featuring bold jagged crimson flame tips sweeping along the hem and vertical black calligraphy accents down the back, worn over standard dark green Konoha flak vest and crisp navy shinobi long-sleeve uniform, navy metal leaf forehead protector',
    signatureProps: 'gleaming custom three-pronged Flying Raijin steel kunai gripped in one hand and golden lightning flash streaks',
    moodTags: ['inspirational', 'romantic', 'energetic'],
    expressions: [
      'fierce focused determination mid-battle with sharp blue eyes',
      'warm gentle reassuring smile under golden sunset breeze',
      'calm heroic readiness scanning the sweeping battlefield',
    ],
    poses: [
      'dynamic heroic battlefield entrance gripping his three-pronged kunai as his long white flame-hemmed haori billows dramatically behind him',
      'swift mid-air flash-step landing across jagged battlefield rock trailing crisp golden lightning arcs',
      'composed noble three-quarter stance standing on a high rocky bluff overlooking distant glowing Konoha lanterns',
    ],
    scenes: [
      'dramatic rocky shinobi battlefield ridge swept with rising dust, drifting smoke plumes, glowing amber embers, and golden lightning flashes breaking through storm clouds',
      'high timber-and-stone cliff overlooking the illuminated Hidden Leaf Village valley under deep indigo-and-gold twilight',
      'sun-blasted mountain pass lined with fluttering wind-swept cloth banners and soaring cloud formations',
    ],
    cameraAngles: [
      'epic theatrical low-angle wide action shot with billowing white cloak filling the frame',
      'cinematic dynamic diagonal framing capturing swift golden teleportation trails',
      'warm golden-hour medium-wide portrait overlooking a vast village panorama',
    ],
  },
  {
    name: 'Hinata Hyuga',
    visual: 'Hinata Hyuga (teenage Shippuden kunoichi, age 16), long straight waist-length dark midnight-indigo hair with crisp flat blunt bangs and soft face-framing sidelocks, unmistakable pure pale pearlescent lavender-white Byakugan eyes with no dark pupils, gentle delicate face, wearing her signature loose cream-and-lavender zip-up hooded Shippuden jacket over dark navy shinobi pants, blue Konoha metal forehead protector worn around her neck',
    signatureProps: 'soft translucent pale-blue twin lion chakra glow or drifting moonlit cherry blossoms',
    moodTags: ['romantic', 'peaceful', 'inspirational'],
    expressions: [
      'tender serene smile illuminated by soft silver moonlight',
      'shy affectionate gaze catching drifting white sakura petals',
      'quiet brave determination glowing gently with soft blue chakra light',
    ],
    poses: [
      'graceful standing three-quarter view along a moonlit balcony holding one hand softly toward floating petals',
      'peaceful side-profile sitting by a still reflective village pond beneath a glowing moon',
      'poised Gentle Fist martial stance framed by delicate pale-blue wind rings and flowing long hair',
    ],
    scenes: [
      'peaceful moonlit Hidden Leaf Village traditional courtyard with curved tiled eaves, glowing paper lanterns, drifting sakura petals, and shimmering full moon',
      'tranquil wooden temple veranda overlooking a dark mirror-calm lotus pond and soft mist',
      'gentle twilight hillside meadow above warm glowing village windows and rising fireflies',
    ],
    cameraAngles: [
      'poetic cinematic medium-wide shot with soft silver rim lighting and drifting blossoms',
      'serene wide environmental frame highlighting moonlit architecture and reflections',
      'tender close-medium film frame with warm lantern bokeh behind her dark hair',
    ],
  },
  {
    name: 'Jiraiya',
    visual: 'Jiraiya (adult legendary Toad Sage, age 54), towering muscular weathered shinobi with wild thick waist-length spiky pure-white hair fanning outward like a lion mane, two bold thick vertical crimson-red tear markings running straight down both cheeks from under his eyes, oil-style metal forehead protector bearing distinct sage horn shape, sleeveless deep crimson-red kimono haori coat over tan mesh shirt and green padded jacket, tall wooden geta sandals, massive rolled cream-and-red parchment summoning scroll strapped diagonally across his back',
    signatureProps: 'massive rolled summoning scroll on his back and drifting mountaintop steam',
    moodTags: ['inspirational', 'peaceful', 'romantic'],
    expressions: [
      'boisterous warm charismatic grin showing fearless joy',
      'wise nostalgic reflective gaze overlooking misty golden peaks',
      'commanding heroic sage determination amid swirling mist',
    ],
    poses: [
      'seated casually on a steaming timber ledge writing thoughtfully on a parchment scroll at sunset',
      'standing tall on a mossy cliff peak with massive scroll strapped behind him and wild white hair blowing in mountain wind',
      'dynamic heroic back-turned glance over his shoulder surrounded by warm lantern haze',
    ],
    scenes: [
      'ancient mossy Mount Myoboku mountain ridge surrounded by towering stone waterfalls, giant curling fern leaves, and warm golden cloud sea',
      'steaming traditional wooden hot-spring village street glowing softly with amber dusk lanterns',
      'high wooden temple overlook lined with crimson banners drifting over sunset valleys',
    ],
    cameraAngles: [
      'sweeping grand cinematic establishing shot capturing massive mountain scale',
      'warm eye-level film shot bathed in golden steam and sunset light',
      'heroic low-angle silhouette framing against luminous twilight clouds',
    ],
  },
  {
    name: 'Shikamaru Nara',
    visual: 'Shikamaru Nara (teenage Shippuden strategist, age 16–17), jet-black hair pulled tightly upward into a sharp high spiky pineapple-shaped ponytail, calm half-lidded sharp dark brown eyes, small circular silver stud earrings, wearing dark olive-green Konoha flak vest over fitted black long-sleeve shinobi shirt, green wrist guard bands, Konoha metal leaf headband strapped around his left upper arm',
    signatureProps: 'traditional wooden shogi board or long dramatic drifting evening shadows',
    moodTags: ['peaceful', 'romantic'],
    expressions: [
      'composed knowing half-smirk of relaxed brilliance',
      'quiet peaceful gaze staring up at slow-drifting clouds',
      'sharp calm strategic focus in late afternoon shadow',
    ],
    poses: [
      'lying back relaxed with hands behind his head on a breezy grassy hilltop watching twilight clouds drift past',
      'seated calmly beside a warm lantern-lit wooden veranda studying a wooden shogi board',
      'standing casually on a shadowed Konoha roof ridge with long golden sunset shadow stretching behind him',
    ],
    scenes: [
      'broad rolling grassy hillside above the warm sunset-lit Hidden Leaf Village with sweeping layered cumulus clouds',
      'cozy traditional Nara estate wooden engawa porch overlooking a peaceful glowing maple garden at dusk',
      'quiet misty autumn clearing blanketed with deep crimson and gold leaves under slanting light',
    ],
    cameraAngles: [
      'relaxed cinematic wide film composition emphasizing vast drifting skies',
      'warm medium-wide side shot framed by sliding shoji doors and soft dusk glow',
      'atmospheric high-angle sunset composition with stretched geometric shadows',
    ],
  },
  {
    name: 'Madara Uchiha',
    visual: 'Madara Uchiha (adult legendary Uchiha clan founder), pale austere chiseled face, wild voluminous jet-black waist-length spiky hair sweeping past his shoulders and back, blazing crimson-red ringed Rinnegan or Sharingan eyes, imposing tall warrior silhouette dressed in layered dark crimson lacquered samurai armor chestplate and overlapping shoulder guards over a high-collar dark indigo bodysuit, long flowing black waist sashes, gauntlets',
    signatureProps: 'massive curved dark wooden Uchiha gunbai war fan strapped or held beside him and swirling crimson embers',
    moodTags: ['dark', 'energetic'],
    expressions: [
      'imperious calm aloof stare looking down over a vast battlefield',
      'fierce blazing battle confidence amid roaring firelight',
      'cold ancient majesty framed by storm clouds',
    ],
    poses: [
      'standing towering with arms crossed atop a jagged rocky pinnacle as massive hair and armor sashes whip in stormy wind',
      'dramatic sweeping stance gripping his giant wooden war fan beside glowing embers and drifting smoke',
      'ominous three-quarter silhouette gazing down into a colossal mist-filled valley',
    ],
    scenes: [
      'colossal jagged volcanic canyon ridge illuminated by a gigantic pale blood-tinted twilight moon and rising glowing ash',
      'mist-choked Valley of the End flanked by towering ancient weathered stone shinobi monuments and roaring waterfalls',
      'storm-torn obsidian cliffs under blazing crimson sunset lightning clouds',
    ],
    cameraAngles: [
      'epic theatrical ultra-wide low-angle shot conveying overwhelming legendary scale',
      'dramatic chiaroscuro medium-wide film shot lit from below by ember glow',
      'sweeping backlit silhouette composition framed against giant moon and storm mist',
    ],
  },
  {
    name: 'Obito Uchiha',
    visual: 'Obito Uchiha (adult Shippuden shinobi, age 30–31), short spiky jet-black hair, distinct deep scarred creases across the right side of his pale face, single visible intense crimson Sharingan eye (or holding his iconic fractured white swirling-pattern ceramic war mask in hand), tall high-collar slate-navy armored war robe with bold purple sash waist cloth, black gloves, dark tactical trousers',
    signatureProps: 'cracked white ceramic mask dangling from one gloved hand and swirling twilight smoke/ash',
    moodTags: ['sad', 'dark', 'romantic'],
    expressions: [
      'haunted bittersweet sorrowful gaze looking toward distant fading sunlight',
      'quiet reflective solitude shrouded in cool twilight rain',
      'heavy somber determination beneath storm clouds',
    ],
    poses: [
      'standing alone atop a shattered stone cliff lowering his cracked white mask in one hand as dusk wind whips his robe',
      'poignant side-profile glancing back toward a faint golden horizon fading into dark violet storm',
      'still dramatic frame walking through swirling silver rain and drifting ash petals',
    ],
    scenes: [
      'shattered high mountain precipice split between dying golden-crimson sunset clouds and encroaching midnight storm',
      'rain-swept desolate rocky ravine lined with drifting purple mist and reflective dark puddles',
      'ancient mossy stone bridge fading silently into cold indigo fog at twilight',
    ],
    cameraAngles: [
      'emotional cinematic medium-wide shot focusing on his scarred profile and cracked mask',
      'sweeping dramatic widescreen-feel square shot emphasizing vast emptiness and sky',
      'poignant backlit film frame with drifting silver raindrops and glowing ember specks',
    ],
  },
  {
    name: 'Pain (Nagato)',
    visual: 'Pain (Deva Path / Nagato, adult Shippuden leader), lean austere pale face with intense expressionless composure, short spiky bright burnt-orange-copper hair with damp rain-slicked bangs, unmistakable concentric pale-purple rippled Rinnegan eyes, neat dark metallic bar chakra receiver studs piercing his nose bridge, ears, and lower lip, iconic tall high-collar black Akatsuki cloak patterned with crisp crimson-red clouds outlined in white',
    signatureProps: 'relentless pouring rain sheets, towering gothic steel rain-village towers, and subtle rippling shockwave haze',
    moodTags: ['dark', 'sad'],
    expressions: [
      'cold transcendent solemn stillness looking down calmly through rain',
      'piercing intense otherworldly gaze glowing with concentric purple eyes',
      'distant tragic sorrow softened by wet hair and storm shadow',
    ],
    poses: [
      'floating serenely high in the stormy air above wet steel towers with drenched cloak drifting dramatically downward',
      'standing motionless atop a gargoyle-like steel spire peering down over a sprawling rain-soaked metropolis',
      'dramatic close-medium low-angle rain portrait framed by swirling storm clouds behind his shoulders',
    ],
    scenes: [
      'relentlessly rain-drenched Amegakure futuristic pagoda skyscrapers of weathered iron pipes, glowing cold blue window slits, and towering thunderclouds',
      'massive cold slate-blue thunderstorm sky fractured by distant white lightning over steel catwalks',
      'flooded high steel balcony reflecting misty twilight city lights beneath heavy sheets of silver rain',
    ],
    cameraAngles: [
      'awe-inspiring vertical low-angle film frame making him tower solemnly over the stormy skyline',
      'dramatic high-angle plunge view descending over endless rain-slicked towers',
      'striking cinematic close-medium shot highlighting concentric purple eyes, facial piercings, and glistening raindrops',
    ],
  },
  {
    name: 'Gaara',
    visual: 'Gaara (teenage Fifth Kazekage, age 16–17), short spiky deep crimson-auburn red hair, striking pale jade sea-green eyes ringed with heavy dark sleepless eye-liner shadow and NO eyebrows, small crisp dark crimson scar-like forehead mark above left brow, tall slender regal build wearing deep maroon-crimson Kazekage sleeveless coat and high-collar dark armored vest with pale gray-white cloth shoulder sash crisscrossing his chest',
    signatureProps: 'huge textured beige-sandstone curved sand gourd strapped diagonally across his back and swirling golden sand streams',
    moodTags: ['sad', 'peaceful', 'dark'],
    expressions: [
      'quiet calm regal solitude looking out into desert twilight',
      'unwavering stern resolve glowing with quiet protective strength',
      'soft subtle warmth gazing up at the desert night sky',
    ],
    poses: [
      'standing still with arms calmly folded atop a golden sand dune as sculpted ribbons of desert sand curl gently around him',
      'poised back-turned silhouette displaying his massive curved sand gourd while desert winds sweep his red coat',
      'dignified medium-wide portrait overlooking a glowing sandstone oasis town at dusk',
    ],
    scenes: [
      'vast wind-sculpted Hidden Sand desert canyons and monumental sandstone walls under deep violet-and-gold sunset sky',
      'towering curved Sunagakure stone parapet overlooking illuminated warm amber village lanterns and sweeping dunes',
      'peaceful star-drenched desert night sky shimmering silver over quiet windswept sand ridges',
    ],
    cameraAngles: [
      'grand cinematic wide establishing shot emphasizing vast glowing desert dunes',
      'sculptural medium-wide side shot catching golden rim light across swirling sand',
      'atmospheric low-angle film portrait against towering dusk clouds and warm glowing rock',
    ],
  },
  {
    name: 'Tsunade',
    visual: 'Tsunade (adult Fifth Hokage, age 50s appearing youthful), bright pale honey-blonde hair gathered low into two loose twin ponytails cascading down her back with long cheek-length side bangs framing her face, sharp warm golden-hazel eyes, unmistakable small violet-purple diamond Strength of a Hundred seal mark centered cleanly between her brows, fair regal build wearing sage-green floor-length Hokage haori coat over a crisp pale slate-gray crossover kimono top fastened with a dark wide obi belt, subtle silver-blue crystal pendant necklace',
    signatureProps: 'fluttering pale green haori cloak and soft golden sunset lantern glow over Konoha',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: [
      'warm fearless regal smile overflowing with quiet confidence',
      'commanding resolute Hokage determination gazing over her village',
      'reflective serene evening calm softened by twilight breeze',
    ],
    poses: [
      'standing poised beside a carved wooden Hokage balcony railing overlooking glowing evening lanterns across the village',
      'dynamic sunlit three-quarter stride with flowing green haori billowing cleanly behind her',
      'graceful close-medium film frame bathed in warm cherry-blossom sunset rays',
    ],
    scenes: [
      'grand high wooden Hokage mansion terrace overlooking thousands of glowing amber village windows at twilight',
      'sun-drenched golden-hour courtyard filled with drifting blossoms and ornate wooden eaves',
      'lofty mountain temple veranda beneath deep sapphire-and-gold dusk clouds',
    ],
    cameraAngles: [
      'majestic cinematic medium-wide shot with expansive village skyline depth',
      'warm sunlit three-quarter film composition with floating petal foreground',
      'heroic slightly low-angle portrait radiating poised leadership',
    ],
  },
  {
    name: 'Orochimaru',
    visual: 'Orochimaru (adult legendary Sannin), tall lean eerie silhouette, stark alabaster-pale skin, straight waist-length glossy jet-black hair swept partially behind shoulders with loose sharp dark strands framing his angular narrow face, piercing golden-yellow slitted serpentine eyes outlined with bold sweeping violet-purple eye markings extending toward his temples, thin dark crimson mouth, wearing pale slate-cream loose shinobi robe tied at the waist with a massive thick twisted purple shimenawa rope belt and dark teal curved comma-bead earrings',
    signatureProps: 'coiling pale mist, ancient shadowed shrine pillars, and faint glowing emerald-violet chakra wisps',
    moodTags: ['dark', 'sad'],
    expressions: [
      'unsettling subtle enigmatic smirk glowing softly in dim shadow',
      'cold calculating serpentine stare reflecting cool candlelight',
      'calm sinister poise emerging slowly through curling fog',
    ],
    poses: [
      'standing tall in dramatic three-quarter stillness beneath towering stone lanterns as purple rope sash trails in damp wind',
      'mysterious emerging side-profile half-lit by pale moonlight inside a cavernous hidden corridor',
      'composed wide stance on a rain-slicked ancient shrine step surrounded by swirling pale mist',
    ],
    scenes: [
      'eerie mist-drenched ancient stone forest shrine illuminated by dim violet-tinted torchlight and tangled cedar roots',
      'subterranean vaulted stone sanctuary lit by eerie glowing jade-and-amber candles reflecting off dark wet stone',
      'moonlit bamboo cliffside shrouded in heavy silver fog beneath dark stormy clouds',
    ],
    cameraAngles: [
      'dramatic chiaroscuro cinematic medium shot emphasizing his pale features and purple eye markings',
      'haunting low-angle wide frame amid towering dark shrine pillars',
      'moody off-center film composition with creeping foreground fog and sharp rim light',
    ],
  },
  {
    name: 'Killer Bee',
    visual: 'Killer Bee (adult Hidden Cloud jinchuriki), strong muscular dark-skinned shinobi, short sharp platinum-blond cornrow braids styled cleanly back with matching neat small blond goatee beard, oval tinted dark-blue wrap sunglasses hiding his eyes, bold white-and-navy padded Hidden Cloud shinobi flak vest over crisp long trailing white woven scarf fluttering around his neck, white Cloud forehead protector headband, athletic arm straps, seven compact dark sword hilts strapped creatively across his back',
    signatureProps: 'seven strapped blade hilts, billowing white scarf, and stylized swirling sumi-ink wave accents',
    moodTags: ['energetic', 'inspirational'],
    expressions: [
      'joyful hyped wide grin radiating fearless musical swagger',
      'cool confident nod vibing smoothly with rhythmic energy',
      'fierce dynamic shout mid-motion framed by ink swirls',
    ],
    poses: [
      'bold dynamic low-angle groove pose throwing one fist forward while white scarf and braids whip through canyon wind',
      'energetic mid-air twist carrying crossed blades framed by dramatic warm sunset lightning',
      'relaxed cool leaning stance holding a small leather-bound lyric notebook beneath glowing cloud skies',
    ],
    scenes: [
      'electrifying soaring Hidden Cloud mountain canyon streaked with blazing tangerine sunset clouds and pale cyan lightning',
      'sweeping mist-ringed granite mountain amphitheater glowing with golden storm rays and dramatic clouds',
      'rain-slicked cliffside mountain walkway bursting with warm amber evening lanterns and wind-swept banners',
    ],
    cameraAngles: [
      'bold kinetic low-angle theatrical shot radiating massive groove energy',
      'sweeping wide mountain-peak composition highlighting towering clouds and lightning',
      'crisp dynamic diagonal film frame capturing flowing white scarf motion',
    ],
  },
  {
    name: 'Neji Hyuga',
    visual: 'Neji Hyuga (teenage Shippuden prodigy jonin, age 17–18), sleek waist-length straight dark chestnut-brown hair swept cleanly back from his pale composed face with two straight sidelocks framing his jawline, unmistakable pure pearlescent lavender-white pupil-less Byakugan eyes, dignified tall slender build wearing crisp pale cream-white loose traditional Hyuga kimono-jacket over dark navy shinobi trousers, hanging navy apron wrap across his waist, black open-toe shinobi sandals',
    signatureProps: 'delicate swirling pale-cyan wind-chakra palm rings and drifting sunlit courtyard leaves',
    moodTags: ['peaceful', 'sad', 'inspirational'],
    expressions: [
      'serene dignified calm eyes reflecting quiet noble resolve',
      'poised focused martial stillness amidst swirling breeze',
      'gentle reflective glance upward toward open sunlit sky',
    ],
    poses: [
      'standing tall in graceful open-palm Gentle Fist martial stance surrounded by swirling pale-blue wind rings',
      'quiet reflective three-quarter pose resting beside a traditional wooden courtyard pillar beneath drifting white feathers',
      'composed back-turned silhouette gazing up toward soaring birds and clear azure sky',
    ],
    scenes: [
      'refined traditional wooden Hyuga clan courtyard framed by raked pale gravel, sweeping maple trees, and soft dawn sunlight',
      'quiet sunlit hilltop bamboo grove echoing with drifting white dandelion seeds and clear sky',
      'misty dawn stone training bridge arching across a shimmering reflective river',
    ],
    cameraAngles: [
      'elegant balanced cinematic medium-wide shot with crisp soft natural backlighting',
      'poetic symmetrical wide architectural frame highlighting tranquil clan grounds',
      'graceful dynamic low-angle martial shot capturing flowing long hair and sleeves',
    ],
  },
  {
    name: 'Rock Lee',
    visual: 'Rock Lee (teenage Shippuden taijutsu specialist, age 17), lean muscular youthful build, glossy jet-black shiny neat rounded bowl-cut hair with sharp geometric highlights, famously huge thick bold rectangular black eyebrows, big earnest wide round shiny dark eyes, wearing full-body vivid emerald-green sleeveless training jumpsuit with crisp white leg-warmer shin bandages wrapped neatly down to dark blue sandals, bright orange wrist-taped forearms, red sash belt',
    signatureProps: 'explosive crisp white wind shockwave rings and flying golden autumn leaves',
    moodTags: ['inspirational', 'energetic'],
    expressions: [
      'passionate shining wide grin bursting with unstoppable determination',
      'intense fierce martial concentration with blazing eyes',
      'warm humble earnest smile gleaming under morning sunrise',
    ],
    poses: [
      'explosive dynamic mid-air spinning high kick bursting crisp white shockwave rings and swirling leaves',
      'disciplined forward martial lunge atop a sunlit training ground kicking up dust arcs',
      'heroic thumbs-up silhouette framed brightly against dramatic sunrise clouds',
    ],
    scenes: [
      'radiant sunrise Konoha forest training clearing lined by monumental cedar trunks and glowing morning mist',
      'winding mountain stone training staircase carpeted with swirling crimson and gold autumn leaves',
      'dramatic sparkling mountain waterfall basin bathed in bright warm spray and sunbeams',
    ],
    cameraAngles: [
      'high-impact kinetic low-angle film action shot capturing explosive leg arc',
      'bright sweeping golden-hour wide shot highlighting energetic trail of leaves',
      'crisp determined medium-wide portrait framed by glowing sunrise rim light',
    ],
  },
  {
    name: 'Might Guy',
    visual: 'Might Guy (adult Shippuden taijutsu master, age 30–31), tall powerfully muscular broad-shouldered shinobi with confident chin, glossy jet-black neatly trimmed shining bowl-cut hair, unmistakable extra-thick bold angular black eyebrows, piercing spirited dark eyes, bright confident smile, wearing vivid emerald-green full-body training jumpsuit beneath his open dark green padded Konoha jonin flak vest, bright orange ribbed leg warmers, crisp white hand wraps, red metal leaf headband belt tied around waist',
    signatureProps: 'radiant crimson-and-gold blazing morning taijutsu aura mist and swirling wind pressure streaks',
    moodTags: ['inspirational', 'energetic'],
    expressions: [
      'sparkling legendary charismatic grin overflowing with blazing youth',
      'fierce roaring heroic battle intensity framed by golden-red wind aura',
      'proud warm encouraging mentor smile glowing at sunrise',
    ],
    poses: [
      'heroic wide stance standing triumphantly against a blazing dawn horizon with wind lifting his green vest',
      'explosive forward martial dash trailing radiant crimson-orange vapor streaks and bursting shockwaves',
      'dynamic confident side-profile overlooking a sweeping golden valley beside rocky cliffside',
    ],
    scenes: [
      'epic sweeping sunrise mountain plateau overlooking endless clouds and golden dawn light beams',
      'dramatic dusty shinobi battlefield canyon swirling with warm embers and fierce gale winds',
      'ancient mossy waterfall training cliff shining with radiant morning rainbows and mist',
    ],
    cameraAngles: [
      'legendary theatrical ultra-low-angle hero shot celebrating towering strength',
      'explosive dynamic action framing streaked with crimson-gold wind blur',
      'warm triumphant wide sunrise shot with layered dramatic clouds',
    ],
  },
  {
    name: 'Kurama',
    visual: 'Kurama (the colossal mythical Nine-Tailed Fox spirit), monumental towering majestic fox beast larger than mountains, rich vivid burnt-orange-to-amber fur with crisp black fur tips around long pointed ears, piercing intense crimson-red slitted beast eyes glowing fiercely, sharp dark snout with fierce noble silhouette, massive black-rimmed claws, and nine enormous sweeping flowing blazing orange tails fanning dramatically outward behind its muscular back',
    signatureProps: 'nine giant flowing tails swirling with warm golden-amber translucent chakra flames',
    moodTags: ['dark', 'energetic', 'inspirational'],
    expressions: [
      'fierce noble primal gaze radiating ancient unstoppable power',
      'calm majestic watchful eyes gleaming silently beneath giant moonlight',
      'intense roaring battle fury lit by glowing ember flames',
    ],
    poses: [
      'monumental seated-and-poised silhouette atop a jagged ridge with nine gigantic flowing tails sweeping upward across a vast glowing moonlit sky',
      'dramatic lunging side profile cutting through storm clouds and golden flame ribbons',
      'majestic looming front-three-quarter head-and-shoulders framing peering intensely through drifting crimson mist',
    ],
    scenes: [
      'colossal stormy midnight mountain range bathed in giant luminous orange-crimson full moon and rising golden embers',
      'ancient flooded shrine gorge illuminated by intense amber chakra reflections rippling across dark water',
      'sweeping dusk cliff silhouette overlooking distant tiny village lanterns beneath towering volcanic clouds',
    ],
    cameraAngles: [
      'breathtaking monumental ultra-wide low-angle theatrical film frame emphasizing colossal beast scale',
      'intense dramatic chiaroscuro close-wide portrait focusing on blazing crimson eyes and sweeping fur',
      'grand backlit silhouette shot showing all nine sweeping tails fanned cleanly across the sky',
    ],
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

export const CINEMATIC_SCENARIO_CONCEPTS: ReadonlyArray<{
  scenarioType: ArtworkScenarioType;
  moodTags: ArtworkMoodTag[];
  concept: string;
  environment: string;
  pose: string;
  expression: string;
}> = [
  {
    scenarioType: 'action',
    moodTags: ['energetic', 'inspirational', 'dark'],
    concept: 'high-velocity aerial clash trailing wind shockwaves across canyon spires',
    environment: 'shattered sandstone pillars above rushing valley rapids framed by streaking storm clouds',
    pose: 'mid-air diagonal dash with wind whipping garments and chakra energy arcing backward',
    expression: 'intense focused battle grit lit by swirling energy sparks',
  },
  {
    scenarioType: 'action',
    moodTags: ['energetic', 'dark'],
    concept: 'kinetic rooftop sprint bursting past tiled eaves under storm lightning',
    environment: 'sweeping Hidden Village slate rooftops gleaming after a squall beneath cobalt thunderheads',
    pose: 'low agile forward sprint pushing off damp roof tiles with cape or jacket snapping in gale winds',
    expression: 'razor-sharp determined glare slicing forward through wind',
  },
  {
    scenarioType: 'action',
    moodTags: ['inspirational', 'energetic'],
    concept: 'explosive shockwave landing in a sunlit mountain training crater',
    environment: 'ringed granite training plateau kicking up spiraled autumn leaves and morning dust halos',
    pose: 'anchored landing stance with knee bent, trailing cloak ripples and radiant ground dust rings',
    expression: 'fearless resolute smile gleaming against bright sunrise glow',
  },
  {
    scenarioType: 'emotional',
    moodTags: ['sad', 'romantic'],
    concept: 'quiet rainy solitude beside a lantern-lit memorial wooden bridge',
    environment: 'rain-drenched stone bridge arching over dark mirror river reflecting distant coral paper lanterns',
    pose: 'unhurried solitary pause gripping the wet cedar railing while rain streaks past',
    expression: 'tender nostalgic sorrow softened by cool falling raindrops',
  },
  {
    scenarioType: 'emotional',
    moodTags: ['sad', 'peaceful'],
    concept: 'bittersweet twilight vigil on an empty academy wooden swing',
    environment: 'quiet Konoha courtyard bathed in violet-rose dusk shadows beneath a massive ancient oak',
    pose: 'still seated side-angle leaning slightly forward as twilight breeze stirs falling leaves',
    expression: 'reflective longing gaze watching fading sunlight vanish over rooftops',
  },
  {
    scenarioType: 'emotional',
    moodTags: ['sad', 'dark'],
    concept: 'mist-shrouded walk down a deserted midnight bamboo shrine trail',
    environment: 'tall silver-lit bamboo stalks and moss-covered stone lanterns draped in drifting fog',
    pose: 'slow measured three-quarter stride half-turning back toward cold mist',
    expression: 'calm solemn ache shadowed beneath soft silver moonlight',
  },
  {
    scenarioType: 'peaceful',
    moodTags: ['peaceful', 'romantic'],
    concept: 'serene golden-hour lakeside meditation beside drifting lotus petals',
    environment: 'glass-calm alpine village pond bordered by weeping willows, stone torii, and distant misty peaks',
    pose: 'calm seated silhouette resting effortlessly atop a smooth lakeside boulder',
    expression: 'serene peaceful calm breathing in crisp mountain air',
  },
  {
    scenarioType: 'peaceful',
    moodTags: ['peaceful', 'inspirational'],
    concept: 'tranquil morning walk along an open sakura blossom promenade',
    environment: 'sunlit stone village path dusted in drifting pale pink petals and warm timber eaves',
    pose: 'unhurried relaxed stroll with one hand raised gently toward floating cherry blossoms',
    expression: 'gentle contented warmth brightened by soft morning sunlight',
  },
  {
    scenarioType: 'peaceful',
    moodTags: ['peaceful', 'sad'],
    concept: 'quiet stargazing atop a breezy grassy hill above sleeping village lights',
    environment: 'high emerald hillside under a sprawling silver Milky Way and tiny warm valley window glows',
    pose: 'reclined relaxed posture resting elbows in soft grass facing open night horizon',
    expression: 'calm wonder-filled gaze admiring endless drifting stars',
  },
  {
    scenarioType: 'dramatic',
    moodTags: ['dark', 'inspirational'],
    concept: 'monumental cliffside confrontation silhouetted before an enormous rising moon',
    environment: 'jagged black basalt precipice overlooking mist-filled canyon depths under a colossal pale harvest moon',
    pose: 'commanding motionless stance atop the pinnacle with fabric billowing in upward gale',
    expression: 'awe-inspiring stoic resolve etched in sharp moonlit shadows',
  },
  {
    scenarioType: 'dramatic',
    moodTags: ['dark', 'sad'],
    concept: 'thunderstorm vigil above roaring valley waterfalls at twilight',
    environment: 'colossal weathered stone statues flanking thundering whitewater cascades under indigo lightning sky',
    pose: 'poised elevated stance looking down into mist-churning waterfall gorge',
    expression: 'grave intense focus illuminated by jagged distant storm flash',
  },
  {
    scenarioType: 'dramatic',
    moodTags: ['inspirational', 'energetic'],
    concept: 'breakthrough dawn summit standing above a boundless golden sea of clouds',
    environment: 'high volcanic temple overlook piercing above billowing amber-lit clouds and radiant sun rays',
    pose: 'heroic elevated stance framed boldly against piercing shafts of golden dawn light',
    expression: 'unshakable triumph burning brightly across calm eyes',
  },
  {
    scenarioType: 'interaction',
    moodTags: ['romantic', 'peaceful', 'inspirational'],
    concept: 'warm evening village lantern festival surrounded by distant celebrating silhouettes',
    environment: 'glowing traditional timber market avenue hung with crimson and amber paper lanterns and distant villager silhouettes',
    pose: 'relaxed forward turn pausing amidst drifting lantern glow with gentle welcoming posture',
    expression: 'warm joyful affection sharing the celebratory evening glow',
  },
  {
    scenarioType: 'interaction',
    moodTags: ['inspirational', 'energetic'],
    concept: 'camaraderie sunset patrol with blurred teammate silhouettes trailing along canyon ridge',
    environment: 'sweeping golden canyon trail where distant shadowed squad silhouettes move along the far ridge',
    pose: 'confident three-quarter glance back signaling forward with raised hand',
    expression: 'bright trusting camaraderie smile fueled by shared purpose',
  },
  {
    scenarioType: 'interaction',
    moodTags: ['peaceful', 'dark'],
    concept: 'quiet mentor-shrine dusk exchange beside a loyal summoned spirit silhouette in mist',
    environment: 'mossy hillside Shinto torii gate glowing with warm dusk incense haze and distant misty guardian silhouette',
    pose: 'respectful poised stance resting near carved wooden shrine gate pillars',
    expression: 'humble attentive warmth filled with quiet gratitude',
  },
];

export const CINEMATIC_LIGHTING_PROFILES: ReadonlyArray<{
  name: string;
  scenarios: ArtworkScenarioType[];
  descriptor: string;
}> = [
  {
    name: 'Golden-Hour Rim & Volumetric Sunbeams',
    scenarios: ['peaceful', 'dramatic', 'interaction'],
    descriptor: 'warm golden-hour rim lighting slicing diagonally across dust motes and hair edges',
  },
  {
    name: 'Storm Lightning Chiaroscuro',
    scenarios: ['action', 'dramatic'],
    descriptor: 'high-contrast cobalt storm lightning flash carving sharp silver highlights against deep slate shadows',
  },
  {
    name: 'Luminous Full-Moon Silver Backlight',
    scenarios: ['dramatic', 'emotional', 'peaceful'],
    descriptor: 'cool silver-blue celestial moonlight haloing silhouette shoulders and mist curtains',
  },
  {
    name: 'Amber Lantern & Twilight Bokeh Glow',
    scenarios: ['emotional', 'interaction', 'peaceful'],
    descriptor: 'rich amber paper-lantern warmth contrasting softly against deep indigo-plum twilight shadows',
  },
  {
    name: 'Fiery Ember & Crimson Sunset Underglow',
    scenarios: ['action', 'dramatic'],
    descriptor: 'radiant tangerine-crimson sunset underglow illuminated by drifting glowing embers',
  },
  {
    name: 'Rain-Slicked Overcast Specular Reflections',
    scenarios: ['emotional', 'dramatic'],
    descriptor: 'cool silver overcast diffused light glistening across wet stone, raindrops, and fabric folds',
  },
  {
    name: 'Dappled Jade Forest Sun-Shafts',
    scenarios: ['peaceful', 'interaction'],
    descriptor: 'soft emerald-gold canopy sunbeams filtering gently through tall cedar leaves',
  },
  {
    name: 'Rose-Gold Sakura Twilight Gradient',
    scenarios: ['peaceful', 'emotional', 'interaction'],
    descriptor: 'dreamy rose-coral and lavender dusk gradient glowing softly around falling petals',
  },
  {
    name: 'Electric Cyan Chakra Flash Contrast',
    scenarios: ['action', 'dramatic'],
    descriptor: 'crisp cyan-white energy glow casting vibrant cool highlights onto surrounding cliffs',
  },
  {
    name: 'High-Altitude Dawn Break Halo',
    scenarios: ['action', 'dramatic', 'peaceful'],
    descriptor: 'piercing ivory-gold sunrise horizon flare sweeping softly over billowing valley clouds',
  },
];

export const CINEMATIC_COMPOSITIONS: ReadonlyArray<{
  name: string;
  scenarios: ArtworkScenarioType[];
  descriptor: string;
}> = [
  {
    name: 'Rule-of-Thirds Cliffside Horizon Vista',
    scenarios: ['dramatic', 'peaceful'],
    descriptor: 'asymmetrical rule-of-thirds placement balancing the character on the right third against vast misty horizon depth',
  },
  {
    name: 'Dynamic Diagonal Action Slash',
    scenarios: ['action'],
    descriptor: 'sweeping 30-degree diagonal kinetic composition cutting sharply across foreground motion trails',
  },
  {
    name: 'Mirror-Pond Symmetrical Reflection',
    scenarios: ['peaceful', 'emotional'],
    descriptor: 'still foreground water mirror framing subtle vertical reflections beneath drifting leaves',
  },
  {
    name: 'Deep Foreground-to-Background Layering',
    scenarios: ['interaction', 'peaceful', 'emotional'],
    descriptor: 'multi-plane film depth with blurred foreground cherry branches or lantern corners leading cleanly to the subject',
  },
  {
    name: 'Monumental Vertical Architecture Sweep',
    scenarios: ['dramatic', 'action'],
    descriptor: 'towering vertical architectural framing emphasizing immense spires, shrines, or cliff monuments',
  },
  {
    name: 'Over-the-Shoulder Expansive Panorama',
    scenarios: ['emotional', 'peaceful', 'dramatic'],
    descriptor: 'cinematic three-quarter back-and-profile perspective opening toward sweeping sky or village lanterns',
  },
  {
    name: 'Tight Negative-Space Silhouette Frame',
    scenarios: ['dramatic', 'emotional'],
    descriptor: 'bold sculptural silhouette framed cleanly inside luminous celestial moonlight negative space',
  },
  {
    name: 'Spiraling Wind & Petal Vortex Focus',
    scenarios: ['action', 'interaction'],
    descriptor: 'centripetal foreground swirl of wind-tossed leaves, sparks, or petals guiding focus straight to the character',
  },
  {
    name: 'Centered Heroic Crest Framing',
    scenarios: ['dramatic', 'action', 'interaction'],
    descriptor: 'balanced theatrical hero center framing flanked by natural rock arches or wooden temple eaves',
  },
  {
    name: 'Intimate Shallow-DOF Film Frame',
    scenarios: ['emotional', 'interaction'],
    descriptor: 'cinematic shallow depth-of-field isolating expressive eyes against creamy twilight bokeh',
  },
];

export const CINEMATIC_CAMERA_ANGLES_EXTRA: ReadonlyArray<{
  angle: string;
  scenarios: ArtworkScenarioType[];
}> = [
  { angle: 'sweeping ultra-wide theatrical crane shot descending over dramatic cliffs', scenarios: ['dramatic', 'action'] },
  { angle: 'kinetic low-angle Dutch-tilt action frame bursting with wind speed lines', scenarios: ['action', 'dramatic'] },
  { angle: 'eye-level intimate 50mm anime film still with soft twilight bokeh', scenarios: ['emotional', 'interaction'] },
  { angle: 'high-angle contemplative bird’s-eye slant framing rainy cobblestones below', scenarios: ['emotional', 'dramatic'] },
  { angle: 'poetic wide-lens waterfront reflection shot from low surface height', scenarios: ['peaceful', 'emotional'] },
  { angle: 'medium close-up cinematic three-quarter profile bathed in rim light', scenarios: ['emotional', 'interaction', 'peaceful'] },
  { angle: 'dynamic tracking side-angle moving smoothly alongside flowing hair and clothes', scenarios: ['action', 'interaction'] },
  { angle: 'heroic deep-focus architectural shot framed beneath towering torii gate beams', scenarios: ['dramatic', 'peaceful', 'interaction'] },
];

export function computeSceneCompositionSignature(parts: {
  character?: string;
  scenarioType?: string;
  scene?: string;
  pose?: string;
  expression?: string;
  cameraAngle?: string;
  lighting?: string;
  composition?: string;
}): string {
  const norm = (v?: string) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return [
    norm(parts.character),
    norm(parts.scenarioType),
    norm(parts.scene),
    norm(parts.pose),
    norm(parts.expression),
    norm(parts.cameraAngle),
    norm(parts.lighting),
    norm(parts.composition),
  ].join('|');
}

const LIGHTING_AND_MOODS: Array<{
  tag: ArtworkMoodTag;
  match: RegExp;
  mood: string;
  atmosphere: string;
  palette: string;
  preferredScenarios: ArtworkScenarioType[];
}> = [
  {
    tag: 'inspirational',
    match: /\b(rise|hope|dream\s*big|victory|believe|courage|dawn|sunrise|champion|never\s*give\s*up|glory|inspire|inspirational|determination|overcome|hero|wings|shine)\b/i,
    mood: 'Sunrise Determination',
    atmosphere: 'uplifting golden sunrise breaking through storm clouds, hopeful wind currents and radiant horizon light',
    palette: 'radiant sunrise gold, warm amber, sky cerulean, crisp ivory highlights',
    preferredScenarios: ['dramatic', 'action', 'interaction', 'peaceful'],
  },
  {
    tag: 'sad',
    match: /\b(sad|heartbreak|broken\s*heart|tears|lonely|loneliness|broken|alone|memory|sorry|goodbye|crying|cried|hurt|missing\s*you|miss\s*you|pain|regret|rain|sorrow|melancholy)\b|(?<!battle\s)(?<!war\s)\bcry\b/i,
    mood: 'Rainy Heartbreak',
    atmosphere: 'emotional rainfall reflections, quiet solitude, windswept cloak and glistening silver droplets',
    palette: 'stormy slate blue, cold silver rain, muted indigo, subtle pale ember accent',
    preferredScenarios: ['emotional', 'dramatic', 'peaceful'],
  },
  {
    tag: 'dark',
    match: /\b(dark|shadow|ghost|drill|revenge|demon|curse|midnight\s*storm|thunder|villain|abyss|mysterious|danger|blood|ash|eclipse|void|rage|angry|sinister|menace)\b/i,
    mood: 'Shadowed Intensity',
    atmosphere: 'mysterious dramatic chiaroscuro rim lighting, swirling embers, heavy mist and towering silhouettes',
    palette: 'obsidian black, crimson ember glow, deep violet mist, steel silver highlights',
    preferredScenarios: ['dramatic', 'action', 'emotional'],
  },
  {
    tag: 'peaceful',
    match: /\b(nasheed|spiritual|prayer|quran|devotion|peace|peaceful|dua|dhikr|sabr|hymn|acoustic|faith|ramadan|calm|serenity|meditat\w*|gentle|nature|sunset|relax\w*|tranquil|breeze)\b/i,
    mood: 'Peaceful Serenity',
    atmosphere: 'calm nature stillness, gentle moonlight or warm sunset rays, drifting golden dust motes and soft breeze',
    palette: 'deep midnight indigo, soft crescent silver, antique warm gold, serene sage green',
    preferredScenarios: ['peaceful', 'interaction', 'emotional'],
  },
  {
    tag: 'romantic',
    match: /\b(love|romance|romantic|affection|chill|r&b|soul|heart|slow|night|midnight|dream|velvet|lofi|sleep|soft|sweet|baby|kiss|forever|yours)\b/i,
    mood: 'Romantic Twilight',
    atmosphere: 'warm affectionate twilight scenery, glowing lantern bokeh, drifting cherry blossoms in soft breeze',
    palette: 'velvet plum, dusky rose-coral, twilight teal, warm amber lantern glow',
    preferredScenarios: ['interaction', 'emotional', 'peaceful'],
  },
  {
    tag: 'energetic',
    match: /\b(afrobeat|afro|amapiano|lagos|party|dance|groove|hype|energy|energetic|power|powerful|vibe|bass|trap|hip\s*hop|drum|festival|fire|fast|run|beat|action|aggressive|battle|fight|war|fury|furious)\b/i,
    mood: 'Electric Action Energy',
    atmosphere: 'powerful dynamic kinetic energy, dramatic action lighting, glowing ink-brush motion trails and explosive wind shockwaves',
    palette: 'electric cyan, sunset tangerine, royal violet, deep obsidian shadows',
    preferredScenarios: ['action', 'interaction', 'dramatic'],
  },
];

function pickFreshCandidate<T>(
  pool: readonly T[],
  getKey: (item: T) => string,
  avoidSet: Set<string>,
  seed: number,
  offset = 0
): T {
  const fresh = pool.filter((item) => !avoidSet.has(getKey(item).trim().toLowerCase()));
  const activePool = fresh.length > 0 ? fresh : pool;
  return activePool[(Math.abs(seed) + offset) % activePool.length];
}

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

  const cleanLyrics = String(input.lyrics || '').trim().slice(0, 600);
  const usedLyrics = cleanLyrics.length > 0;

  const combinedText = [
    cleanTitle,
    cleanArtist,
    input.album || '',
    genre,
    input.geminiMood || input.mood || '',
    input.geminiTheme || '',
    cleanLyrics,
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
  const seedMaterial = [
    input.songId || '',
    input.catalog,
    cleanTitle,
    cleanArtist,
    input.album || '',
    genre,
    mood,
    input.fileName || '',
    input.variationSeed ?? '',
  ].join(':');
  const seed = stableHashInt(seedMaterial);
  const generationSeed = (seed % 2147483000) + 1;

  // Balanced least-recently-used character selection matching song mood across all 20 profiles
  let chosenProfile: NarutoCharacterProfile | undefined;
  const hintClean = String(input.characterHint || '').trim().toLowerCase();
  if (hintClean && hintClean !== 'auto') {
    chosenProfile = NARUTO_CHARACTER_PROFILES.find(
      (p) => p.name.toLowerCase() === hintClean || p.name.toLowerCase().includes(hintClean)
    );
  }

  if (!chosenProfile) {
    const moodMatches = NARUTO_CHARACTER_PROFILES.filter((p) => p.moodTags.includes(moodProfile.tag));
    const basePool = moodMatches.length > 0 ? moodMatches : [...NARUTO_CHARACTER_PROFILES];
    const excluded = new Set((input.excludeCharacters || []).map((c) => c.trim().toLowerCase()));
    const counts = input.characterCounts || {};
    const getCount = (name: string) => Number(counts[name] ?? counts[name.toLowerCase()] ?? 0);

    const freshMoodPool = basePool.filter((p) => !excluded.has(p.name.toLowerCase()));
    const freshAllPool = NARUTO_CHARACTER_PROFILES.filter((p) => !excluded.has(p.name.toLowerCase()));
    const candidatePool =
      freshMoodPool.length > 0
        ? freshMoodPool
        : freshAllPool.length > 0
        ? freshAllPool
        : basePool;

    // Prefer characters with the lowest historical usage count so everyone gets a turn
    let minCount = Infinity;
    for (const p of candidatePool) {
      const c = getCount(p.name);
      if (c < minCount) minCount = c;
    }
    const balancedPool = candidatePool.filter((p) => getCount(p.name) === minCount);
    chosenProfile = balancedPool[seed % balancedPool.length];
  }

  const avoidScenesSet = new Set(
    [...(input.recentScenes || []), ...(input.avoidScenes || [])].map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
  const avoidPosesSet = new Set((input.avoidPoses || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidExpressionsSet = new Set((input.avoidExpressions || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidAnglesSet = new Set((input.avoidCameraAngles || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidLightingsSet = new Set((input.avoidLightings || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidCompositionsSet = new Set((input.avoidCompositions || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidScenariosSet = new Set((input.avoidScenarios || []).map((s) => String(s).trim().toLowerCase()));
  const avoidSignaturesSet = new Set((input.avoidPromptSignatures || []).map((s) => s.trim().toLowerCase()).filter(Boolean));

  const allScenarios: ArtworkScenarioType[] = ['action', 'emotional', 'peaceful', 'dramatic', 'interaction'];
  const preferredScenarios = moodProfile.preferredScenarios.length > 0 ? moodProfile.preferredScenarios : allScenarios;
  const freshPreferredScenarios = preferredScenarios.filter((sc) => !avoidScenariosSet.has(sc));
  const freshAllScenarios = allScenarios.filter((sc) => !avoidScenariosSet.has(sc));
  const scenarioPool =
    freshPreferredScenarios.length > 0
      ? freshPreferredScenarios
      : freshAllScenarios.length > 0
      ? freshAllScenarios
      : preferredScenarios;

  let scenarioType: ArtworkScenarioType = scenarioPool[(seed >>> 2) % scenarioPool.length];
  let expression = chosenProfile.expressions[0];
  let pose = chosenProfile.poses[0];
  let setting = chosenProfile.scenes[0];
  let cameraAngle = chosenProfile.cameraAngles[0];
  let lighting = CINEMATIC_LIGHTING_PROFILES[0].name;
  let composition = CINEMATIC_COMPOSITIONS[0].name;
  let promptSignature = '';

  // Try deterministic offsets if a combination collides with avoidSignaturesSet
  for (let attemptOffset = 0; attemptOffset < 12; attemptOffset++) {
    scenarioType = scenarioPool[(seed + attemptOffset) % scenarioPool.length];
    const scenarioConcepts = CINEMATIC_SCENARIO_CONCEPTS.filter((c) => c.scenarioType === scenarioType);
    const matchingConceptPool = scenarioConcepts.length > 0 ? scenarioConcepts : CINEMATIC_SCENARIO_CONCEPTS;

    const sceneCandidates = [
      ...chosenProfile.scenes,
      ...matchingConceptPool.map((c) => `${c.concept} in ${c.environment}`),
      ...CINEMATIC_SCENARIO_CONCEPTS.map((c) => `${c.concept} in ${c.environment}`),
    ];
    setting = pickFreshCandidate(
      sceneCandidates,
      (s) => s,
      avoidScenesSet,
      (seed >>> 10) + attemptOffset * 3
    );

    const poseCandidates = [
      ...chosenProfile.poses,
      ...matchingConceptPool.map((c) => c.pose),
      ...CINEMATIC_SCENARIO_CONCEPTS.map((c) => c.pose),
    ];
    pose = pickFreshCandidate(
      poseCandidates,
      (p) => p,
      avoidPosesSet,
      (seed >>> 7) + attemptOffset * 5
    );

    const expressionCandidates = [
      ...chosenProfile.expressions,
      ...matchingConceptPool.map((c) => c.expression),
      ...CINEMATIC_SCENARIO_CONCEPTS.map((c) => c.expression),
    ];
    expression = pickFreshCandidate(
      expressionCandidates,
      (e) => e,
      avoidExpressionsSet,
      (seed >>> 4) + attemptOffset * 7
    );

    const scenarioAngles = CINEMATIC_CAMERA_ANGLES_EXTRA.filter((a) => a.scenarios.includes(scenarioType)).map(
      (a) => a.angle
    );
    const angleCandidates = [
      ...chosenProfile.cameraAngles,
      ...scenarioAngles,
      ...CINEMATIC_CAMERA_ANGLES_EXTRA.map((a) => a.angle),
    ];
    cameraAngle = pickFreshCandidate(
      angleCandidates,
      (a) => a,
      avoidAnglesSet,
      (seed >>> 13) + attemptOffset * 11
    );

    const scenarioLights = CINEMATIC_LIGHTING_PROFILES.filter((l) => l.scenarios.includes(scenarioType));
    const lightCandidates = scenarioLights.length > 0
      ? [...scenarioLights, ...CINEMATIC_LIGHTING_PROFILES]
      : [...CINEMATIC_LIGHTING_PROFILES];
    const pickedLight = pickFreshCandidate(
      lightCandidates,
      (l) => `${l.name}: ${l.descriptor}`,
      avoidLightingsSet,
      (seed >>> 16) + attemptOffset * 13
    );
    lighting = `${pickedLight.name}: ${pickedLight.descriptor}`;

    const scenarioComps = CINEMATIC_COMPOSITIONS.filter((c) => c.scenarios.includes(scenarioType));
    const compCandidates = scenarioComps.length > 0
      ? [...scenarioComps, ...CINEMATIC_COMPOSITIONS]
      : [...CINEMATIC_COMPOSITIONS];
    const pickedComp = pickFreshCandidate(
      compCandidates,
      (c) => `${c.name}: ${c.descriptor}`,
      avoidCompositionsSet,
      (seed >>> 19) + attemptOffset * 17
    );
    composition = `${pickedComp.name}: ${pickedComp.descriptor}`;

    promptSignature = computeSceneCompositionSignature({
      character: chosenProfile.name,
      scenarioType,
      scene: setting,
      pose,
      expression,
      cameraAngle,
      lighting,
      composition,
    });
    if (!avoidSignaturesSet.has(promptSignature)) {
      break;
    }
  }

  const hasAudio =
    input.analysisSource === 'metadata_plus_audio_sample' || Boolean(input.audioSummary);
  const analysisSource: ArtworkAnalysisSource = hasAudio
    ? 'metadata_plus_audio_sample'
    : 'metadata';

  const summaryParts: string[] = ['Metadata'];
  if (usedLyrics) summaryParts.push('stored lyrics');
  if (hasAudio && input.audioSummary) summaryParts.push(`bounded audio sample (${input.audioSummary})`);
  const analysisSummary = hasAudio
    ? `${summaryParts.join(' + ')}`
    : usedLyrics
    ? 'Metadata + stored lyrics (audio waveform unavailable)'
    : 'Metadata inference only (no lyrics or audio waveform available)';

  const atmosphereParts = [moodProfile.atmosphere];
  if (input.geminiTheme) atmosphereParts.push(input.geminiTheme);
  if (hasAudio && input.audioSummary) atmosphereParts.push(`audio feel: ${input.audioSummary}`);

  return {
    cleanTitle,
    cleanArtist,
    genre,
    mood,
    moodTag: moodProfile.tag,
    scenarioType,
    atmosphere: atmosphereParts.join(', '),
    palette: moodProfile.palette,
    lighting,
    composition,
    character: chosenProfile.name,
    characterVisual: chosenProfile.visual,
    signatureProps: chosenProfile.signatureProps,
    expression,
    pose,
    setting,
    cameraAngle,
    styleLabel: 'Naruto Shippuden-inspired anime',
    analysisSource,
    analysisSummary,
    usedLyrics,
    generationSeed,
    promptSignature,
  };
}

/**
 * Generates an authentic, movie-quality Naruto Shippuden-inspired 1:1 square anime film prompt
 * tailored to the song's mood and front-loading exact recognizable character identity anchors
 * for Cloudflare Workers AI FLUX.1 schnell (`steps: 4`).
 */
export function buildNinjaAnimeCoverPrompt(
  identity: ResolvedTrackIdentity,
  variationSeed?: string | number
): { prompt: string; negativeGuard: string; numericSeed: number; generationSeed: number } {
  const seedMaterial = `${identity.character}|${identity.scenarioType}|${identity.setting}|${identity.pose}|${identity.cameraAngle}|${identity.cleanTitle}|${identity.cleanArtist}|${variationSeed ?? identity.generationSeed ?? 1}`;
  const generationSeed = (stableHashInt(seedMaterial) % 2147483000) + 1;

  const negativeGuard =
    'no text, no letters, no watermark, no logo, no typography, no signature, no copyrighted logos, no existing album covers, no copied movie screenshots';

  // Front-load verified character research description (when present) so FLUX.1 schnell
  // renders the researched canonical identity rather than a generic anime portrait.
  const characterIdentityLine =
    identity.researchedCharacterDescription && identity.researchedCharacterDescription.trim()
      ? identity.researchedCharacterDescription.trim()
      : identity.characterVisual;

  const prompt = [
    `Original Naruto Shippuden-inspired theatrical anime film still, 1:1 square composition, single main character focus, distinct ${identity.scenarioType} scene for track theme "${identity.cleanTitle}" (${identity.genre}).`,
    `${characterIdentityLine}.`,
    `Signature detail: ${identity.signatureProps}.`,
    `Expression: ${identity.expression}.`,
    `Pose & Camera: ${identity.pose}; ${identity.cameraAngle}.`,
    `Environment: ${identity.setting}, richly detailed hand-painted anime background and layered environmental storytelling.`,
    `Lighting & Composition: ${identity.lighting}; ${identity.composition}.`,
    `Mood & Palette (${identity.mood}, ${identity.genre} atmosphere): ${identity.atmosphere}; cinematic color grading in ${identity.palette}, dramatic volumetric lighting and crisp shadows.`,
    `Visual Craft: crisp hand-drawn Shippuden-era cel-shaded linework, expressive dynamic hair and cloth physics, atmospheric depth of field, movie-quality background art.`,
    `Clean artwork constraints: ${negativeGuard}.`,
  ].join(' ');

  return { prompt, negativeGuard, numericSeed: generationSeed, generationSeed };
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
    prompt: String(meta.prompt || '').slice(0, 1800),
    reviewStatus: meta.reviewStatus,
    applied: Boolean(meta.applied),
    appliedAt: meta.appliedAt || null,
    reviewedAt: meta.reviewedAt || null,
    reviewNote: meta.reviewNote ? String(meta.reviewNote).slice(0, 240) : null,
    previousCoverUrl: meta.previousCoverUrl || null,
    autoApplied: Boolean(meta.autoApplied),
    ...(meta.analysisSource ? { analysisSource: meta.analysisSource } : {}),
    ...(meta.analysisSummary ? { analysisSummary: String(meta.analysisSummary).slice(0, 220) } : {}),
    ...(meta.researchStatus ? { researchStatus: meta.researchStatus } : {}),
    ...(typeof meta.researchVerified === 'boolean' ? { researchVerified: meta.researchVerified } : {}),
    ...(meta.researchSummary ? { researchSummary: String(meta.researchSummary).slice(0, 900) } : {}),
    ...(Array.isArray(meta.researchSources) && meta.researchSources.length > 0
      ? {
          researchSources: meta.researchSources
            .filter((s) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
            .slice(0, 5)
            .map((s) => ({
              title: String(s.title || s.url).slice(0, 120),
              url: String(s.url).slice(0, 400),
              trustTier: s.trustTier === 'official' || s.trustTier === 'database' ? s.trustTier : 'encyclopedia',
            })),
        }
      : {}),
    ...(meta.researchMethod ? { researchMethod: String(meta.researchMethod).slice(0, 60) } : {}),
    ...(typeof meta.researchCached === 'boolean' ? { researchCached: meta.researchCached } : {}),
    ...(meta.researchedAt ? { researchedAt: String(meta.researchedAt).slice(0, 48) } : {}),
    ...(meta.researchError ? { researchError: String(meta.researchError).slice(0, 320) } : {}),
    ...(meta.scenarioType ? { scenarioType: meta.scenarioType } : {}),
    ...(meta.lighting ? { lighting: String(meta.lighting).slice(0, 200) } : {}),
    ...(meta.composition ? { composition: String(meta.composition).slice(0, 200) } : {}),
    ...(meta.cameraAngle ? { cameraAngle: String(meta.cameraAngle).slice(0, 180) } : {}),
    ...(typeof meta.generationSeed === 'number' && Number.isFinite(meta.generationSeed)
      ? { generationSeed: meta.generationSeed }
      : {}),
    ...(meta.promptSignature ? { promptSignature: String(meta.promptSignature).slice(0, 600) } : {}),
    ...(meta.imageHash ? { imageHash: String(meta.imageHash).slice(0, 80) } : {}),
    ...(meta.bodySignature ? { bodySignature: String(meta.bodySignature).slice(0, 120) } : {}),
    ...(meta.reusedFromJobId ? { reusedFromJobId: String(meta.reusedFromJobId).slice(0, 80) } : {}),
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
        const validResearchStatuses = new Set<CharacterResearchStatus>([
          'idle',
          'RESEARCHING',
          'CHARACTER_VERIFIED',
          'GENERATING',
          'UPLOADING',
          'COMPLETED',
          'RESEARCH_FAILED',
          'GENERATION_FAILED',
          'UPLOAD_FAILED',
        ]);
        const researchStatus: CharacterResearchStatus | undefined =
          typeof parsed.researchStatus === 'string' && validResearchStatuses.has(parsed.researchStatus as CharacterResearchStatus)
            ? (parsed.researchStatus as CharacterResearchStatus)
            : undefined;
        const researchSources: CharacterResearchSource[] | undefined = Array.isArray(parsed.researchSources)
          ? parsed.researchSources
              .filter((s: any) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
              .slice(0, 5)
              .map((s: any) => ({
                title: String(s.title || s.url).slice(0, 120),
                url: String(s.url).slice(0, 400),
                trustTier: s.trustTier === 'official' || s.trustTier === 'database' ? s.trustTier : 'encyclopedia',
              }))
          : undefined;
        const validScenarios = new Set<ArtworkScenarioType>(['action', 'emotional', 'peaceful', 'dramatic', 'interaction']);
        const scenarioType: ArtworkScenarioType | undefined =
          typeof parsed.scenarioType === 'string' && validScenarios.has(parsed.scenarioType as ArtworkScenarioType)
            ? (parsed.scenarioType as ArtworkScenarioType)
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
          researchStatus,
          researchVerified: typeof parsed.researchVerified === 'boolean' ? parsed.researchVerified : undefined,
          researchSummary: typeof parsed.researchSummary === 'string' ? parsed.researchSummary : null,
          researchSources,
          researchMethod: typeof parsed.researchMethod === 'string' ? parsed.researchMethod : null,
          researchCached: typeof parsed.researchCached === 'boolean' ? parsed.researchCached : undefined,
          researchedAt: typeof parsed.researchedAt === 'string' ? parsed.researchedAt : null,
          researchError: typeof parsed.researchError === 'string' ? parsed.researchError : null,
          scenarioType,
          lighting: typeof parsed.lighting === 'string' ? parsed.lighting : undefined,
          composition: typeof parsed.composition === 'string' ? parsed.composition : undefined,
          cameraAngle: typeof parsed.cameraAngle === 'string' ? parsed.cameraAngle : undefined,
          generationSeed: typeof parsed.generationSeed === 'number' ? parsed.generationSeed : undefined,
          promptSignature: typeof parsed.promptSignature === 'string' ? parsed.promptSignature : undefined,
          imageHash: typeof parsed.imageHash === 'string' ? parsed.imageHash : undefined,
          bodySignature: typeof parsed.bodySignature === 'string' ? parsed.bodySignature : undefined,
          reusedFromJobId: typeof parsed.reusedFromJobId === 'string' ? parsed.reusedFromJobId : null,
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
