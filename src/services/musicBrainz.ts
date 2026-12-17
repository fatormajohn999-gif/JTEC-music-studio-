// ==============================================================================
// JTEC MUSIC — MUSICBRAINZ & COVER ART ARCHIVE LOOKUP SERVICE
// ==============================================================================

export interface MusicBrainzSearchParams {
  title?: string;
  artist?: string;
  album?: string;
  fileName?: string;
  durationSeconds?: number;
  limit?: number;
}

export interface MusicBrainzCandidate {
  recordingId: string;
  score: number;
  title: string;
  artist: string;
  album: string;
  releaseId: string | null;
  releaseDate: string;
  country: string;
  durationSeconds: number;
  tags: string[];
  suggestedGenre: string;
  coverArtUrl: string | null;
  musicBrainzUrl: string;
}

export interface MusicBrainzClientOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  minIntervalMs?: number;
}

const IGNORED_PLACEHOLDERS = new Set([
  'untitled',
  'unknown',
  'unknown artist',
  'single',
  'music',
  'track',
  'audio',
  'song',
]);

const DEFAULT_RATE_LIMIT_MS = 1100;
let lastRequestAtMs = 0;

function escapeLuceneTerm(raw: string): string {
  return String(raw || '')
    .replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1')
    .trim();
}

export function cleanMetadataNoise(raw: string): string {
  return String(raw || '')
    .replace(/\.(mp3|m4a|wav|flac|ogg|opus|aac|webm)$/i, '')
    .replace(/^\d{10,16}_[a-z0-9]{4,12}_/i, '')
    .replace(/\[(official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|hd|hq|320kbps|128kbps|explicit)\]/gi, '')
    .replace(/\((official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|audio)\)/gi, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function inferQueryFromFileName(fileName: string): { artist?: string; title?: string } {
  const cleaned = cleanMetadataNoise(fileName);
  if (!cleaned) return {};
  const parts = cleaned.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    const artist = parts[0].trim();
    const title = parts.slice(1).join(' - ').trim();
    return {
      artist: artist && !IGNORED_PLACEHOLDERS.has(artist.toLowerCase()) ? artist : undefined,
      title: title && !IGNORED_PLACEHOLDERS.has(title.toLowerCase()) ? title : undefined,
    };
  }
  return {
    title: !IGNORED_PLACEHOLDERS.has(cleaned.toLowerCase()) ? cleaned : undefined,
  };
}

export function buildMusicBrainzQuery(params: MusicBrainzSearchParams): string {
  const rawTitle = cleanMetadataNoise(params.title || '');
  const rawArtist = cleanMetadataNoise(params.artist || '');
  const rawAlbum = cleanMetadataNoise(params.album || '');

  const inferred = params.fileName ? inferQueryFromFileName(params.fileName) : {};

  const title = rawTitle && !IGNORED_PLACEHOLDERS.has(rawTitle.toLowerCase())
    ? rawTitle
    : inferred.title || '';
  const artist = rawArtist && !IGNORED_PLACEHOLDERS.has(rawArtist.toLowerCase())
    ? rawArtist
    : inferred.artist || '';
  const album = rawAlbum && !IGNORED_PLACEHOLDERS.has(rawAlbum.toLowerCase())
    ? rawAlbum
    : '';

  const clauses: string[] = [];
  if (title) {
    clauses.push(`recording:"${escapeLuceneTerm(title)}"`);
  }
  if (artist) {
    clauses.push(`artist:"${escapeLuceneTerm(artist)}"`);
  }
  if (album) {
    clauses.push(`release:"${escapeLuceneTerm(album)}"`);
  }

  if (clauses.length === 0 && params.fileName) {
    const fallbackText = cleanMetadataNoise(params.fileName);
    if (fallbackText) {
      clauses.push(escapeLuceneTerm(fallbackText));
    }
  }

  if (clauses.length > 0 && params.durationSeconds && params.durationSeconds > 15) {
    const durMs = Math.round(params.durationSeconds * 1000);
    const minMs = Math.max(1000, durMs - 10000);
    const maxMs = durMs + 10000;
    clauses.push(`dur:[${minMs} TO ${maxMs}]`);
  }

  return clauses.join(' AND ');
}

function toTitleCase(text: string): string {
  return String(text || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function formatArtistCredit(artistCredit: any): string {
  if (!Array.isArray(artistCredit) || artistCredit.length === 0) {
    return 'Unknown Artist';
  }
  return artistCredit
    .map((item) => {
      const name = item?.name || item?.artist?.name || '';
      const join = item?.joinphrase || '';
      return `${name}${join}`;
    })
    .join('')
    .trim() || 'Unknown Artist';
}

function pickPrimaryRelease(releases: any): {
  id: string | null;
  title: string;
  date: string;
  country: string;
} {
  if (!Array.isArray(releases) || releases.length === 0) {
    return { id: null, title: 'Single', date: '', country: '' };
  }
  const official =
    releases.find((r) => String(r?.status || '').toLowerCase() === 'official' && r?.['release-group']?.['primary-type'] === 'Album') ||
    releases.find((r) => String(r?.status || '').toLowerCase() === 'official') ||
    releases[0];

  return {
    id: official?.id ? String(official.id) : null,
    title: String(official?.title || 'Single').trim() || 'Single',
    date: String(official?.date || '').trim(),
    country: String(official?.country || '').trim(),
  };
}

async function waitForRateLimit(minIntervalMs: number, signal?: AbortSignal): Promise<void> {
  if (minIntervalMs <= 0) return;
  const elapsed = Date.now() - lastRequestAtMs;
  const waitMs = minIntervalMs - elapsed;
  if (waitMs > 0) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, waitMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });
  }
  lastRequestAtMs = Date.now();
}

export async function searchMusicBrainzRecordings(
  params: MusicBrainzSearchParams,
  options: MusicBrainzClientOptions = {}
): Promise<MusicBrainzCandidate[]> {
  const query = buildMusicBrainzQuery(params);
  if (!query) {
    throw new Error('Enter a track title, artist name, or filename before querying MusicBrainz.');
  }

  const minInterval = options.minIntervalMs ?? DEFAULT_RATE_LIMIT_MS;
  await waitForRateLimit(minInterval, options.signal);

  const limit = Math.min(Math.max(Number(params.limit) || 6, 1), 15);
  const url = `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=${limit}&inc=artist-credits+releases+tags`;
  const fetchFn = options.fetchImpl ?? fetch;

  const response = await fetchFn(url, {
    method: 'GET',
    signal: options.signal,
    headers: {
      Accept: 'application/json',
      'User-Agent': 'JTECMusicAdmin/1.0 (https://github.com/fatormajohn999-gif/JTEC-MUSIC)',
    },
  });

  if (response.status === 503 || response.status === 429) {
    throw new Error('MusicBrainz rate limit reached. Wait a moment and retry.');
  }
  if (!response.ok) {
    throw new Error(`MusicBrainz lookup failed (HTTP ${response.status}).`);
  }

  const data = await response.json();
  const recordings = Array.isArray(data?.recordings) ? data.recordings : [];

  return recordings.map((rec: any): MusicBrainzCandidate => {
    const release = pickPrimaryRelease(rec?.releases);
    const rawTags = Array.isArray(rec?.tags)
      ? [...rec.tags]
          .sort((a, b) => (Number(b?.count) || 0) - (Number(a?.count) || 0))
          .map((t) => toTitleCase(String(t?.name || '')))
          .filter(Boolean)
          .slice(0, 5)
      : [];

    const releaseId = release.id;

    return {
      recordingId: String(rec?.id || ''),
      score: Math.min(100, Math.max(0, Number(rec?.score) || 0)),
      title: String(rec?.title || 'Untitled').trim() || 'Untitled',
      artist: formatArtistCredit(rec?.['artist-credit']),
      album: release.title,
      releaseId,
      releaseDate: release.date || String(rec?.['first-release-date'] || ''),
      country: release.country,
      durationSeconds: rec?.length ? Math.round(Number(rec.length) / 1000) : 0,
      tags: rawTags,
      suggestedGenre: rawTags[0] || '',
      coverArtUrl: releaseId ? `https://coverartarchive.org/release/${releaseId}/front-500` : null,
      musicBrainzUrl: rec?.id ? `https://musicbrainz.org/recording/${rec.id}` : 'https://musicbrainz.org',
    };
  });
}

export async function lookupCoverArtArchiveForRelease(
  releaseId: string,
  options: MusicBrainzClientOptions = {}
): Promise<{ frontUrl: string | null }> {
  const cleanId = String(releaseId || '').trim();
  if (!/^[a-f0-9-]{16,64}$/i.test(cleanId)) {
    return { frontUrl: null };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(`https://coverartarchive.org/release/${cleanId}`, {
      method: 'GET',
      signal: options.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return { frontUrl: null };
    const json = await res.json();
    const images = Array.isArray(json?.images) ? json.images : [];
    const front = images.find((img: any) => img?.front) || images[0];
    const url = front?.thumbnails?.['500'] || front?.thumbnails?.large || front?.image || null;
    return { frontUrl: typeof url === 'string' ? url : null };
  } catch {
    return { frontUrl: null };
  }
}
