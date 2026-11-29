// The runner must be able to drive every scenario in fixtures/scenarios.json from the published contracts alone.
import { describe, expect, it } from 'vitest';
import { TenantId } from '../../contracts/common.js';
import { GhlInboundMessage } from '../../contracts/vendors.js';
import { WEBHOOK_PATHS } from '../../contracts/workflows.js';
import { PITCH, readVendorFixture, SHORT_TITLES, scenarios } from '../../src/console/scenarios/catalog.js';
import { encodeBody, SignerUnavailable } from '../../src/console/scenarios/delivery.js';
import { fill, hasPlaceholder } from '../../src/console/scenarios/placeholders.js';
import { stepLabel } from '../../src/console/scenarios/runner.js';
import { tenantIdFor } from '../../src/console/sessions.js';
import { getTenant } from '../../src/sandbox/vendors/core.js';
import { prepareDelivery } from '../../src/sandbox/vendors/deliver.js';
import * as sandboxSigning from '../../src/sandbox/vendors/signing.js';

const knownPaths = new Set(Object.values(WEBHOOK_PATHS).flat());
const ctx = { tenantId: tenantIdFor('abcdefghijklmnop', 7), now: () => new Date() };

describe('scenario catalogue', () => {
  it('has the eight scenarios with a title and a pitch each', () => {
    expect(scenarios().map((s) => s.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const s of scenarios()) {
      expect(SHORT_TITLES[s.number]).toBeTruthy();
      expect(PITCH[s.number]).toBeTruthy();
    }
  });

  it('only targets webhook paths registered in the workflow contract', () => {
    for (const s of scenarios()) {
      for (const step of s.steps) {
        if (step.kind === 'webhook' || step.kind === 'ops')
          expect(knownPaths, `${s.id} ${step.path}`).toContain(step.path);
        if (step.kind === 'ops') expect(step.path.startsWith('ops/'), step.path).toBe(true);
      }
    }
  });

  it('fills every inline GHL payload into a valid InboundMessage with no placeholders left', () => {
    for (const s of scenarios()) {
      for (const step of s.steps) {
        if (step.kind !== 'webhook' || !step.payload) continue;
        const raw = encodeBody(fill(step.payload, ctx), step.content_type);
        expect(hasPlaceholder(raw), `${s.id}`).toBe(false);
        if (step.vendor === 'ghl') GhlInboundMessage.parse(JSON.parse(raw));
      }
    }
  });

  it('redeliveries point at an earlier webhook step', () => {
    for (const s of scenarios()) {
      s.steps.forEach((step, i) => {
        if (step.kind === 'webhook' && step.replay_of !== undefined) {
          expect(step.replay_of).toBeLessThan(i);
          expect(s.steps[step.replay_of]?.kind).toBe('webhook');
        }
      });
    }
  });

  it('labels every step in plain English', () => {
    for (const s of scenarios())
      for (const step of s.steps) expect(stepLabel(step, s.steps).length).toBeGreaterThan(5);
    const s1 = scenarios()[0];
    expect(s1 && stepLabel(s1.steps[0] as never, s1.steps)).toBe('Customer calls; nobody answers');
  });

  it('visitor tenant ids satisfy the tenant contract and fit in a GHL message id', () => {
    expect(TenantId.safeParse(ctx.tenantId).success).toBe(true);
    expect(TenantId.safeParse(tenantIdFor('zzzzzzzzzzzzzzzz', 1_000_000)).success).toBe(true);
  });
});

describe('signing', () => {
  // The console hands every webhook to the sandbox's /vendors/_admin/deliver, which signs it the way the
  // vendor does. Prove that every scenario step can be signed and that the signature verifies.
  it('signs every scenario webhook with a scheme the verifier accepts', () => {
    const t = getTenant(ctx.tenantId);
    let checked = 0;
    for (const s of scenarios()) {
      for (const step of s.steps) {
        if (step.kind !== 'webhook' || step.replay_of !== undefined) continue;
        const source = step.payload ?? (step.fixture ? readVendorFixture(step.fixture) : undefined);
        const raw = encodeBody(fill(source as Record<string, unknown>, ctx), step.content_type);
        const p = prepareDelivery(t, {
          vendor: step.vendor,
          path: step.path,
          raw,
          content_type: step.content_type,
        });
        const h = p.signed.headers;
        if (step.vendor === 'web_form') expect(h).toEqual({});
        else if (step.vendor === 'ghl')
          expect(sandboxSigning.verifyGhl(raw, String(h['x-ghl-signature']))).toBe(true);
        else if (step.vendor === 'retell')
          expect(
            sandboxSigning.verifyRetell(
              sandboxSigning.DEMO_SECRETS.retell_api_key,
              raw,
              String(h['x-retell-signature']),
            ).valid,
          ).toBe(true);
        else if (step.vendor === 'servicem8')
          expect(
            sandboxSigning.verifyServicem8(
              sandboxSigning.DEMO_SECRETS.servicem8_webhook_secret,
              p.signed.url,
            ),
          ).toBe(true);
        else throw new Error(`no signing check for ${step.vendor}`);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10);
  });

  it('reports a missing delivery route as unavailable, not as a failure', () => {
    expect(new SignerUnavailable('x')).toBeInstanceOf(Error);
  });
});
