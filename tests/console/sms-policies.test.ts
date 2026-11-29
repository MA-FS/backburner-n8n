// Pins the three SMS counting policies (console counter, mock carrier billing, workflow sender) on the
// cases where they differ by design.
import { describe, expect, it } from 'vitest';
import { countSegments } from '../../src/code-nodes/gsm7.js';
import { smsInfo } from '../../src/console/gsm7.js';
import { segmentsOf } from '../../src/sandbox/vendors/twilio.js';

const policies = (t: string) => ({
  console: [smsInfo(t).encoding, smsInfo(t).segments],
  carrier: [segmentsOf(t).encoding, segmentsOf(t).segments],
  sender: [countSegments(t).encoding, countSegments(t).segments],
});

describe('SMS counting policies', () => {
  it('an empty message is 0 segments on the phone and for the sender, 1 billed by the carrier', () => {
    expect(policies('')).toEqual({ console: ['GSM-7', 0], carrier: ['GSM-7', 1], sender: ['GSM-7', 0] });
  });
  it('ESC is a basic septet only on the phone counter', () => {
    expect(policies('a\u001bb')).toEqual({
      console: ['GSM-7', 1],
      carrier: ['UCS-2', 1],
      sender: ['UCS-2', 1],
    });
  });
  it('an extension character straddling the 153-septet boundary costs the sender a segment', () => {
    const t = `${'a'.repeat(152)}€${'a'.repeat(152)}`;
    expect(policies(t)).toEqual({ console: ['GSM-7', 2], carrier: ['GSM-7', 2], sender: ['GSM-7', 3] });
  });
  it('a surrogate pair straddling the 67-unit boundary costs the sender a segment', () => {
    const t = `${'ж'.repeat(66)}😀${'ж'.repeat(66)}`;
    expect(policies(t)).toEqual({ console: ['UCS-2', 2], carrier: ['UCS-2', 2], sender: ['UCS-2', 3] });
  });
});
