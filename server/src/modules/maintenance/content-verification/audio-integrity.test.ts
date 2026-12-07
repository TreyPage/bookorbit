import { inspectAudioProbe } from './audio-integrity';

describe('inspectAudioProbe', () => {
  it('rejects containers without audio', () => {
    expect(inspectAudioProbe({ streams: [{ codec_type: 'video' }] })).toBe('No audio stream found');
  });

  it('rejects explicitly zero duration', () => {
    expect(inspectAudioProbe({ streams: [{ codec_type: 'audio', duration: '0' }] })).toBe('Audio duration is zero');
  });

  it('accepts positive or unknown duration', () => {
    expect(inspectAudioProbe({ streams: [{ codec_type: 'audio', duration: '12' }] })).toBeNull();
    expect(inspectAudioProbe({ streams: [{ codec_type: 'audio', duration: 'N/A' }] })).toBeNull();
  });
});
