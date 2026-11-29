import { describe, expect, it } from 'vitest';
import {
  blankToNull,
  candidatePhone,
  candidateTimezone,
  jobSummary,
  monthName,
} from '../../src/code-nodes/candidates.js';
import { toE164Au } from '../../src/code-nodes/phone.js';

describe('candidatePhone', () => {
  it.each([
    ['0491 570 006', '+61491570006'],
    ['+61 491 570 006', '+61491570006'],
    ['61491570006', '+61491570006'],
    ['(03) 5550 1234', '+61355501234'],
    ['04-9157-0006', '+61491570006'],
  ])('reads %s as %s', (raw, e164) => expect(candidatePhone(raw)).toBe(e164));

  it.each(['+1 415 555 0100', '611234567890', 'abc', '', null, undefined])('refuses %s', (raw) =>
    expect(candidatePhone(raw)).toBeNull(),
  );

  it('is the campaign rule, not the general one: international numbers are refused, 61 then any digit is read', () => {
    expect(toE164Au('+1 415 555 0100')).toBe('+14155550100');
    expect(candidatePhone('+1 415 555 0100')).toBeNull();
    expect(toE164Au('61191570006')).toBeNull();
    expect(candidatePhone('61191570006')).toBe('+61191570006');
  });
});

describe('candidateTimezone', () => {
  it('reads the state in any case, and Broken Hill by its postcode', () => {
    expect(candidateTimezone('vic', '3000')).toBe('Australia/Melbourne');
    expect(candidateTimezone('NSW', '2880')).toBe('Australia/Broken_Hill');
    expect(candidateTimezone(null, '2880')).toBe('Australia/Broken_Hill');
    expect(candidateTimezone('NSW', 2880)).toBe('Australia/Sydney');
  });
  it('is null for an unknown or missing state', () => {
    expect(candidateTimezone('XX', '3000')).toBeNull();
    expect(candidateTimezone(null, null)).toBeNull();
    expect(candidateTimezone(' SA', '5000')).toBeNull();
  });
});

describe('candidate copy', () => {
  it('trims values and reads blanks as null', () => {
    expect(blankToNull(' Sam ')).toBe('Sam');
    expect(blankToNull('   ')).toBeNull();
    expect(blankToNull(0)).toBe('0');
    expect(blankToNull(undefined)).toBeNull();
  });
  it('summarises a job by its first matching keyword, plumbing otherwise', () => {
    expect(jobSummary('Replace HWS')).toBe('hot water system');
    expect(jobSummary('blocked drain and leaking tap')).toBe('blocked drain');
    expect(jobSummary('burst water main')).toBe('water pipe repair');
    expect(jobSummary(null)).toBe('plumbing');
  });
  it('names the month of a local stamp', () => {
    expect(monthName('2025-03-31 23:30:00')).toBe('March');
    expect(monthName('2025-12-01')).toBe('December');
  });
});
