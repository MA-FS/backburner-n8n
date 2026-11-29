import { describe, expect, it } from 'vitest';
import { smsInfo } from '../../src/console/gsm7.js';

describe('smsInfo (GSM-7 segment counter)', () => {
  it('fits 160 plain characters in one segment', () => {
    expect(smsInfo('a'.repeat(160))).toMatchObject({
      encoding: 'GSM-7',
      units: 160,
      segments: 1,
      remaining: 0,
    });
  });
  it('splits at 153 septets per segment once over 160', () => {
    expect(smsInfo('a'.repeat(161)).segments).toBe(2);
    expect(smsInfo('a'.repeat(306)).segments).toBe(2);
    expect(smsInfo('a'.repeat(307)).segments).toBe(3);
  });
  it('counts extension characters as two septets', () => {
    expect(smsInfo('€[]').units).toBe(6);
    expect(smsInfo(`${'a'.repeat(159)}€`).segments).toBe(2);
  });
  it('switches to UCS-2 for curly quotes, dashes and emoji, and names the culprits', () => {
    const info = smsInfo('We’ll be there 9–11am 👍');
    expect(info.encoding).toBe('UCS-2');
    expect(info.offenders).toEqual(['’', '–', '👍']);
    expect(smsInfo('’'.repeat(70)).segments).toBe(1);
    expect(smsInfo('’'.repeat(71)).segments).toBe(2);
  });
  it('treats an empty message as zero segments', () => {
    expect(smsInfo('').segments).toBe(0);
  });
  it('is self-contained so it can be serialised into the browser script', () => {
    const revived = new Function(`return (${smsInfo.toString()})`)() as typeof smsInfo;
    expect(revived('Hi from Sam')).toEqual(smsInfo('Hi from Sam'));
  });
});
