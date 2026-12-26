import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../config/formats';
import { loadSettings, saveSettings } from './savedSettings';

const createMemoryStorage = (): Storage => {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: key => store.get(key) ?? null,
    key: index => Array.from(store.keys())[index] ?? null,
    removeItem: key => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
};

describe('savedSettings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults videoQualityMode to crf when storage is empty', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    const loaded = loadSettings();
    expect(loaded.settings.videoQualityMode).toBe('crf');
  });

  it('always loads videoQualityMode as crf even when size was previously saved', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    saveSettings({
      codec: 'FLAC',
      settings: {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoQualityMode: 'size',
        x264Crf: '20',
      },
    });

    const loaded = loadSettings();
    expect(loaded.codec).toBe('FLAC');
    expect(loaded.settings.x264Crf).toBe('20');
    expect(loaded.settings.videoQualityMode).toBe('crf');
  });
});
