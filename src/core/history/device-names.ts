/**
 * Pure, deterministic & random Nature-themed device name generator.
 *
 * - Desktop series: grounded / stationary nature (trees, peaks, stones, landmarks)
 * - Mobile series: light / agile nature (birds, winds, waters)
 *
 * Cosmetic only — never used for identity, crypto, or sync ordering.
 */

export type DevicePlatform = 'desktop' | 'mobile';

export const NATURE_ADJECTIVES: readonly string[] = [
  'Amber',
  'Autumn',
  'Bright',
  'Calm',
  'Clear',
  'Cobalt',
  'Copper',
  'Coral',
  'Crisp',
  'Dappled',
  'Dusky',
  'Emerald',
  'Frosty',
  'Gentle',
  'Golden',
  'Indigo',
  'Ivory',
  'Jade',
  'Misty',
  'Mossy',
  'Ochre',
  'Quiet',
  'Russet',
  'Saffron',
  'Silver',
  'Solar',
  'Starry',
  'Sunny',
  'Verdant',
  'Warm',
];

export const DESKTOP_NATURE_NOUNS: readonly string[] = [
  'Alder',
  'Aspen',
  'Basalt',
  'Birch',
  'Canyon',
  'Cedar',
  'Cliff',
  'Crag',
  'Cypress',
  'Elm',
  'Fir',
  'Glacier',
  'Granite',
  'Grove',
  'Hemlock',
  'Juniper',
  'Larch',
  'Maple',
  'Mesa',
  'Oak',
  'Pine',
  'Quartz',
  'Redwood',
  'Ridge',
  'Sequoia',
  'Slate',
  'Spruce',
  'Summit',
  'Walnut',
  'Willow',
];

export const MOBILE_NATURE_NOUNS: readonly string[] = [
  'Breeze',
  'Brook',
  'Cloud',
  'Creek',
  'Dove',
  'Drift',
  'Falcon',
  'Finch',
  'Gale',
  'Heron',
  'Jay',
  'Kestrel',
  'Kinglet',
  'Kite',
  'Lark',
  'Martin',
  'Merlin',
  'Osprey',
  'Plover',
  'Ripple',
  'Robin',
  'Sparrow',
  'Stream',
  'Swallow',
  'Swift',
  'Tern',
  'Thrush',
  'Warbler',
  'Wren',
  'Zephyr',
];

const FALLBACK_NATURE_NOUNS: readonly string[] = [
  ...DESKTOP_NATURE_NOUNS,
  ...MOBILE_NATURE_NOUNS,
];

const LEGACY_DEFAULT_NAME_RE = /^Obsidian-Device(?:-\d+)?$/i;

/**
 * FNV-1a 32-bit hash for deterministic word selection from a string seed.
 */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Generates a human-readable Nature device name from the Desktop or Mobile series.
 * When `seed` is provided, selection is deterministic; otherwise uses `random()`.
 */
export function generateNatureDeviceName(
  platform: DevicePlatform,
  seed?: string,
  random: () => number = Math.random,
): string {
  const nouns = platform === 'mobile' ? MOBILE_NATURE_NOUNS : DESKTOP_NATURE_NOUNS;

  if (seed !== undefined && seed.trim().length > 0) {
    const normalized = `${platform}:${seed.trim()}`;
    const adjIdx = fnv1a32(`adj:${normalized}`) % NATURE_ADJECTIVES.length;
    const nounIdx = fnv1a32(`noun:${normalized}`) % nouns.length;
    return `${NATURE_ADJECTIVES[adjIdx]} ${nouns[nounIdx]}`;
  }

  const adjIdx = Math.floor(random() * NATURE_ADJECTIVES.length) % NATURE_ADJECTIVES.length;
  const nounIdx = Math.floor(random() * nouns.length) % nouns.length;
  return `${NATURE_ADJECTIVES[adjIdx]} ${nouns[nounIdx]}`;
}

/**
 * Generates a deterministic Nature fallback name for an unknown/legacy peer ID
 * whose platform and custom name have not been published yet.
 */
export function generateFallbackDeviceName(peerId: string): string {
  const trimmed = peerId.trim();
  if (trimmed.length === 0) {
    return 'Unknown';
  }
  const adjIdx = fnv1a32(`fallback-adj:${trimmed}`) % NATURE_ADJECTIVES.length;
  const nounIdx = fnv1a32(`fallback-noun:${trimmed}`) % FALLBACK_NATURE_NOUNS.length;
  return `${NATURE_ADJECTIVES[adjIdx]} ${FALLBACK_NATURE_NOUNS[nounIdx]}`;
}

/**
 * Returns true if `name` is blank or matches the legacy `Obsidian-Device(-NNN)` default.
 */
export function isLegacyDefaultDeviceName(name: string | undefined | null): boolean {
  if (!name) {
    return true;
  }
  const trimmed = name.trim();
  return trimmed.length === 0 || LEGACY_DEFAULT_NAME_RE.test(trimmed);
}
