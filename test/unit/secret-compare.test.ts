import { describe, it, expect } from 'vitest';
import { secretEquals, requestToken } from '../../src/lib/secret-compare.js';
import { toErrorResult, McpToolError } from '../../src/lib/errors.js';

describe('secretEquals', () => {
  it('matches only the exact secret', () => {
    expect(secretEquals('s3cret-token', 's3cret-token')).toBe(true);
    expect(secretEquals('s3cret-tokeN', 's3cret-token')).toBe(false);
    expect(secretEquals('s3cret', 's3cret-token')).toBe(false);
  });
  it('is closed when no secret is configured or no token given', () => {
    expect(secretEquals('', 'x')).toBe(false);
    expect(secretEquals(undefined, 'x')).toBe(false);
    expect(secretEquals('x', null)).toBe(false);
    expect(secretEquals(['x'], 'x')).toBe(false);
  });
});

describe('requestToken', () => {
  it('prefers the Bearer header, falls back to ?token=', () => {
    expect(requestToken({ authorization: 'Bearer abc' }, { token: 'q' })).toBe('abc');
    expect(requestToken({}, { token: 'q' })).toBe('q');
    expect(requestToken({ authorization: 'Basic zzz' }, {})).toBeNull();
    expect(requestToken({}, { token: ['a', 'b'] })).toBeNull();
  });
});

describe('toErrorResult', () => {
  it('keeps classified messages and hides unexpected internals', () => {
    expect(toErrorResult(new McpToolError('INVALID_INPUT', 'bad name')).content[0].text).toBe('[INVALID_INPUT] bad name');
    const r = toErrorResult(new Error('ECONNREFUSED 10.0.0.5:6379 /srv/app/secret.json'));
    expect(r.content[0].text).toBe('[UNKNOWN] Unexpected server error. Please try again.');
  });
});
