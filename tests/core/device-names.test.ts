import {
  DESKTOP_NATURE_NOUNS,
  MOBILE_NATURE_NOUNS,
  NATURE_ADJECTIVES,
  generateFallbackDeviceName,
  generateNatureDeviceName,
  isLegacyDefaultDeviceName,
} from '../../src/core/history/device-names';

describe('device-names', () => {
  it('uses disjoint desktop and mobile noun series with no adjective overlap', () => {
    const desktopSet = new Set(DESKTOP_NATURE_NOUNS);
    const mobileSet = new Set(MOBILE_NATURE_NOUNS);
    const adjSet = new Set(NATURE_ADJECTIVES);

    for (const noun of desktopSet) {
      expect(mobileSet.has(noun)).toBe(false);
      expect(adjSet.has(noun)).toBe(false);
    }
    for (const noun of mobileSet) {
      expect(adjSet.has(noun)).toBe(false);
    }
  });

  it('generates platform-specific Nature names deterministically and randomly', () => {
    const desktopName = generateNatureDeviceName('desktop', 'peer-abc');
    const mobileName = generateNatureDeviceName('mobile', 'peer-abc');

    expect(desktopName).toBe(generateNatureDeviceName('desktop', 'peer-abc'));
    expect(mobileName).toBe(generateNatureDeviceName('mobile', 'peer-abc'));
    expect(desktopName).not.toBe(mobileName);

    const [dAdj, dNoun] = desktopName.split(' ');
    const [mAdj, mNoun] = mobileName.split(' ');
    expect(NATURE_ADJECTIVES).toContain(dAdj);
    expect(DESKTOP_NATURE_NOUNS).toContain(dNoun);
    expect(NATURE_ADJECTIVES).toContain(mAdj);
    expect(MOBILE_NATURE_NOUNS).toContain(mNoun);

    const randomMobile = generateNatureDeviceName('mobile', undefined, () => 0);
    expect(randomMobile).toBe(`${NATURE_ADJECTIVES[0]} ${MOBILE_NATURE_NOUNS[0]}`);
  });

  it('generates deterministic fallback names and detects legacy defaults', () => {
    expect(generateFallbackDeviceName('135346')).toBe(generateFallbackDeviceName('135346'));
    expect(generateFallbackDeviceName('   ')).toBe('Unknown');

    expect(isLegacyDefaultDeviceName('')).toBe(true);
    expect(isLegacyDefaultDeviceName('Obsidian-Device')).toBe(true);
    expect(isLegacyDefaultDeviceName('Obsidian-Device-428')).toBe(true);
    expect(isLegacyDefaultDeviceName('Amber Cedar')).toBe(false);
    expect(isLegacyDefaultDeviceName('My MacBook')).toBe(false);
  });
});
