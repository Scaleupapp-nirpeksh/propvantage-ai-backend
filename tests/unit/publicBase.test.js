import { publicHost, publicApiRoot } from '../../utils/publicBase.js';

describe('public addresses work whether PUBLIC_API_BASE_URL has /api or not', () => {
  const saved = process.env.PUBLIC_API_BASE_URL;
  afterEach(() => { if (saved === undefined) delete process.env.PUBLIC_API_BASE_URL; else process.env.PUBLIC_API_BASE_URL = saved; });

  test.each([
    ['https://api.prop-vantage.com', 'https://api.prop-vantage.com'],
    ['https://api.prop-vantage.com/', 'https://api.prop-vantage.com'],
    ['https://api.prop-vantage.com/api', 'https://api.prop-vantage.com'],
    ['https://api.prop-vantage.com/api/', 'https://api.prop-vantage.com'],
    ['  http://127.0.0.1:5055/API  ', 'http://127.0.0.1:5055'],
  ])('%s → %s', (value, host) => {
    process.env.PUBLIC_API_BASE_URL = value;
    expect(publicHost()).toBe(host);
    expect(publicApiRoot()).toBe(`${host}/api`);
  });

  test('falls back to the live host, and a more specific setting wins', () => {
    delete process.env.PUBLIC_API_BASE_URL;
    expect(publicHost()).toBe('https://api.prop-vantage.com');
    expect(publicApiRoot('https://leads.example.com/api')).toBe('https://leads.example.com/api');
    expect(publicHost('', undefined)).toBe('https://api.prop-vantage.com');
  });
});
