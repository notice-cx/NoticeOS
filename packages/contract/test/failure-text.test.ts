import { describe, expect, it } from 'vitest';
import { savedFailureText, withoutAddress } from '../src/failure-text.js';

const BING = 'https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=invented-key';

describe('failure text without an address', () => {
  it.each([
    // The runtime's own texts: no space before the address, and a list of them.
    [`Too many redirects.${BING}, ${BING}`, 'Too many redirects.'],
    [`Fetch API cannot load: ${BING}`, 'Fetch API cannot load'],
    [BING, 'The request failed.'],
    ['Network connection lost.', 'Network connection lost.'],
  ])('%s', (text, shown) => {
    expect(withoutAddress(text, 'The request failed.')).toBe(shown);
    expect(savedFailureText(text)).toBe(shown);
  });

  it('keeps an address without a key in a saved text', () => {
    const text = 'Enable the API at https://console.example.com/apis and try again.';
    expect(savedFailureText(text)).toBe(text);
  });
});
