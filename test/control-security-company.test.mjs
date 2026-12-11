import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { test } from 'node:test';
import { providerJson } from '../lib/control/providers.mjs';
import { GATEWAY_ORIGIN, providerBaseUrl, providerLookup } from '../lib/control/security.mjs';

test('company base URL accepts only the fixed origin and root path', () => {
  assert.equal(providerBaseUrl(GATEWAY_ORIGIN, 'company'), GATEWAY_ORIGIN);
  assert.equal(providerBaseUrl(`${GATEWAY_ORIGIN}/`, 'company'), GATEWAY_ORIGIN);
  for (const input of [null, 'bad-url', 'http://127.0.0.1:4000', 'http://litellm.wckj.com:4001',
    'https://litellm.wckj.com:4000', 'http://litellm.wckj.com.evil.test:4000',
    'http://user:pass@litellm.wckj.com:4000', `${GATEWAY_ORIGIN}/v1`,
    `${GATEWAY_ORIGIN}?x=1`, `${GATEWAY_ORIGIN}#x`]) {
    assert.throws(() => providerBaseUrl(input, 'company'), {
      statusCode: 400, code: 'INVALID_INPUT', message: '公司网关地址固定',
    });
  }
});

function lookup(mode, addresses, all = true) {
  const answers = addresses.map(address => ({ address, family: isIP(address) }));
  const checked = providerLookup(mode, (host, options, callback) => {
    assert.equal(host, 'litellm.wckj.com');
    assert.equal(options.all, true);
    callback(null, answers);
  });
  return new Promise((resolve, reject) => checked('litellm.wckj.com', { all }, (error, address, family) => {
    if (error) reject(error);
    else resolve(all ? address : [address, family]);
  }));
}

test('company lookup allows public and RFC 1918 IPv4 answers, rejecting the entire set on a forbidden answer', async () => {
  for (const address of ['10.2.3.4', '172.16.2.3', '172.31.255.254', '192.168.2.3', '8.8.8.8']) {
    assert.deepEqual(await lookup('company', [address], false), [address, 4]);
  }
  assert.equal((await lookup('company', ['10.0.0.1', '8.8.8.8'])).length, 2);
  for (const address of ['127.0.0.1', '::1', '169.254.169.254', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
    await assert.rejects(lookup('company', ['10.0.0.1', address]), /Disallowed provider address/);
  }
  await assert.rejects(lookup('company', []), /Disallowed provider address/);
  for (const mode of [false, 'public']) {
    await assert.rejects(lookup(mode, ['10.0.0.1']), /Disallowed provider address/);
  }
  for (const mode of [true, 'local']) {
    assert.deepEqual(await lookup(mode, ['127.0.0.1'], false), ['127.0.0.1', 4]);
  }
});

test('company model requests assert exact hostname before invoking the transport', async () => {
  for (const baseUrl of ['http://127.0.0.1:4000', 'http://litellm.wckj.com.evil.test:4000']) {
    let calls = 0;
    await assert.rejects(providerJson(async () => { calls++; }, {
      baseUrl, apiKey: 'fixture-only', endpoint: 'models', timeoutMs: 1000, lookupMode: 'company',
    }), { kind: 'invalid' });
    assert.equal(calls, 0);
  }
});
