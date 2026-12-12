import { parseSosText } from '../../sos';
import {
  cleanFileName,
  encodeFileText,
  FILE_MAX_BYTES,
  fileDisplayText,
  formatBytes,
  parseFileText,
  type FileRef,
} from '../fileRef';

const HASH = 'ab'.repeat(32);
const photo: FileRef = {
  kind: 'photo',
  hash: HASH,
  size: 245_000,
  mime: 'image/jpeg',
  name: 'IMG_0001.jpg',
  width: 1600,
  height: 1200,
};

describe('fileRef', () => {
  it('round-trips a photo with a caption', () => {
    const text = encodeFileText(photo, 'Gate B, north side');
    expect(text.startsWith('📷 Photo (239 KB)\nGate B, north side\n\u2063WTFILE1:photo:')).toBe(
      true
    );
    expect(parseFileText(text)).toEqual({ ref: photo, caption: 'Gate B, north side' });
    expect(fileDisplayText(text)).toBe('📷 Photo (239 KB)\nGate B, north side');
    expect(parseSosText(text)).toBeNull();
  });

  it('round-trips a file with a unicode name and no caption', () => {
    const ref: FileRef = {
      ...photo,
      kind: 'file',
      mime: 'application/pdf',
      name: 'திட்டம் plan: v2.pdf',
      width: 0,
      height: 0,
    };
    const text = encodeFileText(ref);
    expect(text.split('\n')[0]).toBe('📎 திட்டம் plan: v2.pdf (239 KB)');
    expect(parseFileText(text)).toEqual({ ref, caption: '' });
  });

  it('keeps a multi-line caption and strips the marker char from it', () => {
    const text = encodeFileText(photo, 'line 1\n\u2063line 2');
    expect(parseFileText(text)?.caption).toBe('line 1\nline 2');
  });

  it('rejects bad refs when encoding', () => {
    expect(() => encodeFileText({ ...photo, hash: 'AB'.repeat(32) })).toThrow();
    expect(() => encodeFileText({ ...photo, size: 0 })).toThrow();
    expect(() => encodeFileText({ ...photo, size: FILE_MAX_BYTES + 1 })).toThrow();
    expect(() => encodeFileText({ ...photo, mime: 'image jpeg' })).toThrow();
  });

  it('ignores ordinary text and malformed markers', () => {
    expect(parseFileText('hello')).toBeNull();
    expect(parseFileText('📷 Photo\nWTFILE1:photo:' + HASH)).toBeNull(); // no marker char
    const good = encodeFileText(photo);
    expect(parseFileText(good.replace(HASH, 'zz'.repeat(32)))).toBeNull();
    expect(parseFileText(good.replace(':245000:', ':-5:'))).toBeNull();
    expect(parseFileText(good.replace(':245000:', `:${FILE_MAX_BYTES + 1}:`))).toBeNull();
    expect(parseFileText(good.replace(':photo:', ':video:'))).toBeNull();
    expect(parseFileText(good + ':extra')).toBeNull();
    expect(parseFileText(good.replace(/:[A-Za-z0-9_-]+$/, ':***'))).toBeNull();
  });

  it('cleans names', () => {
    expect(cleanFileName('../../etc/passwd')).toBe('passwd');
    expect(cleanFileName('C:\\Users\\me\\a\nb.txt')).toBe('a b.txt');
    expect(cleanFileName('')).toBe('file');
    expect(Array.from(cleanFileName('x'.repeat(200))).length).toBe(80);
  });

  it('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(3.5 * 1024 * 1024)).toBe('3.5 MB');
  });
});
