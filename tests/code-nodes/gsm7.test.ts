import { describe, expect, it } from 'vitest';
import { countSegments, normaliseGsm7, prepareSms, smsEncoding } from '../../src/code-nodes/gsm7.js';

describe('normaliseGsm7', () => {
  it('rewrites the punctuation models like to use', () => {
    expect(normaliseGsm7('We’re free 9–11am — does that suit…?')).toBe(
      "We're free 9-11am - does that suit...?",
    );
    expect(normaliseGsm7('“flexi hose”')).toBe('"flexi hose"');
  });

  it('drops emoji and the spaces they leave behind', () => {
    expect(normaliseGsm7('Booked in 👍 see you Tuesday 😀!')).toBe('Booked in see you Tuesday!');
    expect(normaliseGsm7('Thanks ❤️')).toBe('Thanks');
  });

  it('keeps GSM-7 accents and strips the rest', () => {
    expect(normaliseGsm7('Café crème')).toBe('Café crème'); // é and è are GSM-7
    expect(normaliseGsm7('José Álvarez')).toBe('José Alvarez'); // Á is not
  });

  it('keeps characters with no safe replacement, which forces UCS-2', () => {
    const text = normaliseGsm7('Hi 李华');
    expect(text).toBe('Hi 李华');
    expect(smsEncoding(text)).toBe('UCS-2');
  });
});

describe('countSegments', () => {
  it('fits 160 GSM-7 characters in one segment, then 153 per segment', () => {
    expect(countSegments('a'.repeat(160))).toMatchObject({ encoding: 'GSM-7', segments: 1, remaining: 0 });
    expect(countSegments('a'.repeat(161)).segments).toBe(2);
    expect(countSegments('a'.repeat(306)).segments).toBe(2);
    expect(countSegments('a'.repeat(307)).segments).toBe(3);
  });

  it('counts extension characters as two septets and never splits them', () => {
    expect(countSegments('€'.repeat(80))).toMatchObject({ units: 160, segments: 1 });
    expect(countSegments(`${'a'.repeat(152)}{`)).toMatchObject({ units: 154, segments: 1 });
    // 152 + 2 septets would straddle the 153 boundary of a multi-part message: the escape moves on.
    expect(countSegments(`${'a'.repeat(152)}{${'a'.repeat(10)}`).segments).toBe(2);
    expect(countSegments(`${'a'.repeat(152)}{${'a'.repeat(10)}`).remaining).toBe(153 - 12);
  });

  it('uses 70 / 67 UTF-16 units for UCS-2', () => {
    expect(countSegments('李'.repeat(70)).segments).toBe(1);
    expect(countSegments('李'.repeat(71)).segments).toBe(2);
    expect(countSegments('李'.repeat(134)).segments).toBe(2);
    expect(countSegments('李'.repeat(135)).segments).toBe(3);
  });

  it('is zero segments for an empty body', () => {
    expect(countSegments('').segments).toBe(0);
  });

  it('packs whole characters where an escape or a surrogate pair reaches a part boundary', () => {
    // 306 septets would fit two parts by division; the escape pair at 153-154 starts the second part.
    expect(countSegments(`${'a'.repeat(152)}{${'a'.repeat(152)}`)).toMatchObject({ units: 306, segments: 3 });
    // 134 UTF-16 units, with the emoji's surrogate pair at units 67-68.
    expect(countSegments(`${'ж'.repeat(66)}😀${'ж'.repeat(66)}`)).toMatchObject({
      encoding: 'UCS-2',
      units: 134,
      segments: 3,
    });
  });

  it('treats ESC as outside the character set', () => {
    expect(smsEncoding('a\u001bb')).toBe('UCS-2');
  });
});

describe('prepareSms', () => {
  it('normalises before counting, so one en dash does not cost a second segment', () => {
    const body = `${'a'.repeat(150)} 9–11am`;
    expect(countSegments(body)).toMatchObject({ encoding: 'UCS-2', segments: 3 });
    expect(prepareSms(body, 2)).toMatchObject({ encoding: 'GSM-7', segments: 1, within_cap: true });
  });

  it('flags bodies over the cap', () => {
    expect(prepareSms('a'.repeat(400), 2)).toMatchObject({ segments: 3, within_cap: false });
  });
});
