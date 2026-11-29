export function cleanDisplayTitle(rawTitle?: string): string {
  if (!rawTitle) return 'Untitled Track';
  let title = rawTitle.replace(/_/g, ' ');

  const tagPattern =
    /\s*[\(\[]\s*(?:official\s*(?:music\s*)?(?:video|audio|visualizer|lyric\s*video|lyrics)?|lyric\s*video|lyrics?|audio(?:\s*only)?|music\s*video|visualizer|hd|hq|4k|explicit|clean\s*version)\s*[\)\]]/gi;
  let prev = '';
  while (prev !== title) {
    prev = title;
    title = title.replace(tagPattern, '');
  }

  title = title.replace(/(?:[\s\-_|•]*[\(\[]?\d{8,}[\)\]]?)+$/g, '');

  title = title
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s\-_|•]+$/g, '')
    .replace(/^[\s\-_|•]+/g, '')
    .trim();

  return title || 'Untitled Track';
}

export function cleanDisplayArtist(rawArtist?: string): string {
  const cleaned = (rawArtist || '').replace(/\s{2,}/g, ' ').trim();
  if (!cleaned || /^(unknown(\s*artist)?|artist|none|null|undefined)$/i.test(cleaned)) {
    return 'JTEC MUSIC';
  }
  return cleaned;
}

export function cleanDisplayAlbum(rawAlbum?: string): string {
  const cleaned = (rawAlbum || '').replace(/\s{2,}/g, ' ').trim();
  return cleaned || 'JTEC MUSIC';
}
