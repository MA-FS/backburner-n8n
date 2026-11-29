import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseFormBody } from '../../src/code-nodes/signatures.js';
import { bodyDigest, formEncode, jsonWebhookBody } from '../../src/code-nodes/webhook-body.js';
import { runCodeNode } from '../support/code-node.js';

describe('webhook body helpers', () => {
  it('digests the raw bytes as received', () => {
    const raw = '{"type":"InboundMessage", "body":"Café ok?"}';
    expect(bodyDigest(raw)).toBe(createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex'));
    expect(bodyDigest('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it("uses n8n's parsed JSON body when it has fields, otherwise parses the raw bytes", () => {
    expect(jsonWebhookBody({ a: 1 }, '{"b":2}')).toEqual({ a: 1 });
    expect(jsonWebhookBody({}, '{"b":2}')).toEqual({ b: 2 });
    expect(jsonWebhookBody(undefined, '{"b":2}')).toEqual({ b: 2 });
    expect(jsonWebhookBody('text', '[1,2]')).toEqual([1, 2]);
    expect(jsonWebhookBody([], 'null')).toBeNull();
    expect(jsonWebhookBody({}, 'not json')).toEqual({});
    expect(jsonWebhookBody(null, '')).toEqual({});
  });

  it('writes fields back as a form body in their own order', () => {
    expect(formEncode({ To: '+61491570006', Body: 'Hi & bye 100%', n: 3, ok: true })).toBe(
      'To=%2B61491570006&Body=Hi%20%26%20bye%20100%25&n=3&ok=true',
    );
    expect(formEncode({})).toBe('');
  });

  it('parses a form body: + is a space, a bare name is empty, the last of a repeated field wins', () => {
    const body = parseFormBody('Body=Burst+pipe%21&Flag&To=%2B61&Body=second&&');
    expect(body).toEqual({ Body: 'second', Flag: '', To: '+61' });
    expect(Object.keys(body)).toEqual(['Body', 'Flag', 'To']);
  });
});

// The readers in the inbound workflows, run as n8n runs them, against what the helpers say they return.
const headers = { 'content-type': 'x', 'x-backburner-tenant': 'v-123', 'x-signature': 'sig' };

describe('JSON webhook readers (GHL, Retell)', () => {
  const nodes: Array<[string, string]> = [
    ['in-ghl-inbound-message', 'Read raw body'],
    ['in-retell-call-analyzed', 'Read raw body'],
  ];
  const raw = '{ "type": "InboundMessage",  "locationId": "loc-1", "body": "Café — ok?" }';
  for (const [workflow, node] of nodes) {
    it(`${workflow}: keeps the raw bytes from the binary and parses them`, async () => {
      const out = await runCodeNode(workflow, node, {
        json: { headers, body: {}, webhookUrl: 'https://n8n.example/webhook/x' },
        binary: raw,
      });
      expect(out).toEqual([
        {
          json: {
            tenant_id: 'v-123',
            raw_body: raw,
            raw_digest: bodyDigest(raw),
            headers,
            url: 'https://n8n.example/webhook/x',
            body: jsonWebhookBody({}, raw),
          },
        },
      ]);
    });
    it(`${workflow}: without a binary, re-serialises the parsed body`, async () => {
      const body = { type: 'InboundMessage', locationId: 'loc-1' };
      const out = await runCodeNode(workflow, node, { json: { body } });
      const expected = JSON.stringify(body);
      expect(out).toEqual([
        {
          json: {
            tenant_id: 'local',
            raw_body: expected,
            raw_digest: bodyDigest(expected),
            headers: {},
            url: '',
            body,
          },
        },
      ]);
    });
    it(`${workflow}: a body that is not JSON reads as {}`, async () => {
      const out = (await runCodeNode(workflow, node, { json: { headers }, binary: 'oops' })) as Array<{
        json: Record<string, unknown>;
      }>;
      expect(out[0]?.json.body).toEqual({});
      expect(out[0]?.json.raw_body).toBe('oops');
    });
  }
});

describe('form webhook readers (Twilio)', () => {
  const nodes: Array<[string, string]> = [
    ['in-twilio-inbound-sms', 'Read raw body'],
    ['in-twilio-inbound-sms', 'Read status body'],
    ['in-missed-call', 'Read raw body'],
  ];
  const raw = 'AccountSid=AC1&Body=Burst+pipe%21+Help&From=%2B61491570006&Body=again&NumMedia=0';
  for (const [workflow, node] of nodes) {
    it(`${workflow} / ${node}: keeps the raw bytes and parses the form`, async () => {
      const out = await runCodeNode(workflow, node, {
        json: { headers, webhookUrl: 'https://n8n.example/webhook/t' },
        binary: raw,
      });
      expect(out).toEqual([
        {
          json: {
            tenant_id: 'v-123',
            raw_body: raw,
            raw_digest: bodyDigest(raw),
            headers,
            url: 'https://n8n.example/webhook/t',
            body: parseFormBody(raw),
          },
        },
      ]);
    });
    it(`${workflow} / ${node}: without a binary, re-encodes the parsed fields`, async () => {
      const body = { AccountSid: 'AC1', Body: 'Hi & bye', NumMedia: 0 };
      const out = await runCodeNode(workflow, node, { json: { body } });
      const expected = formEncode(body);
      expect(out).toEqual([
        {
          json: {
            tenant_id: 'local',
            raw_body: expected,
            raw_digest: bodyDigest(expected),
            headers: {},
            url: '',
            body: parseFormBody(expected),
          },
        },
      ]);
    });
  }
});

describe('the lead form and ServiceM8 readers digest the same way', () => {
  it('in-lead-form: digest of the raw bytes; a body that is not an object reads as {}', async () => {
    const raw = '{"client_id":"stringybark","name":"Sam"}';
    const out = (await runCodeNode('in-lead-form', 'Read raw body', {
      json: { headers },
      binary: raw,
    })) as Array<{
      json: Record<string, unknown>;
    }>;
    expect(out[0]?.json).toEqual({
      tenant_id: 'v-123',
      raw_body: raw,
      raw_digest: bodyDigest(raw),
      headers,
      body: { client_id: 'stringybark', name: 'Sam' },
    });
    const scalar = (await runCodeNode('in-lead-form', 'Read raw body', { json: {}, binary: '42' })) as Array<{
      json: Record<string, unknown>;
    }>;
    expect(scalar[0]?.json.body).toEqual({});
  });

  it('sync-servicem8-job-completed: keeps the raw bytes ServiceM8 posted', async () => {
    const raw = '{ "object": "job", "entry": [ { "uuid": "j-1" } ] }';
    const out = (await runCodeNode('sync-servicem8-job-completed', 'Read webhook', {
      json: { headers, body: JSON.parse(raw), webhookUrl: 'https://n8n.example/webhook/sm8' },
      binary: raw,
    })) as Array<{ json: Record<string, unknown> }>;
    expect(out[0]?.json).toMatchObject({ raw_body: raw, raw_digest: bodyDigest(raw), job_uuid: 'j-1' });
  });

  it('sync-servicem8-job-completed: without a binary, digests the re-serialised body; the query is re-encoded', async () => {
    const body = { object: 'job', entry: [{ uuid: 'j-1', changed_fields: ['status'], time: 't' }] };
    const query = { client: 'stringybark', token: 'a b+c' };
    const out = (await runCodeNode('sync-servicem8-job-completed', 'Read webhook', {
      json: { headers, query, body, webhookUrl: 'https://n8n.example/webhook/sm8' },
    })) as Array<{ json: Record<string, unknown> }>;
    expect(out[0]?.json).toMatchObject({
      client_id: 'stringybark',
      raw_body: JSON.stringify(body),
      raw_digest: bodyDigest(JSON.stringify(body)),
      url: `https://n8n.example/webhook/sm8?${formEncode(query)}`,
      job_uuid: 'j-1',
    });
  });
});
