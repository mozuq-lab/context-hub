import { expect, test } from 'vitest';
import * as fc from 'fast-check';
import { memoText, options, timeout } from './arbitraries.js';
import { findSecrets, redactText, secretSettings } from '../../src/secrets.js';

const settings = secretSettings({ privacy: { redactSecrets: true, patterns: [] } });
const alnum = fc.string({ unit: fc.constantFrom(...'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789'.split('')), minLength: 40, maxLength: 60 });
/** 伏せ字の規則に当たりそうな断片。鍵の名前・区切り・引用符・既知の形式の頭・長い英数字・伏せ字そのもの。 */
const fragment = fc.oneof(
  fc.constantFrom('password', 'PW', 'パスワード', '暗証番号', 'PIN', 'pass', 'token', 'api_key', 'は', ':', '=', '：', ' = ', '"', "'", '「', '[伏せ字:APIキー]', '[伏せ字:', 'Bearer ', 'https://user:', '@example.com', '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', '0412', '2024年', 'sk-ant-', 'sk-', 'ghp_', 'AKIA', 'xoxb-', 'eyJ', '.'),
  alnum,
  memoText(20),
);
const secretish = fc.array(fragment, { maxLength: 12 }).map(parts => parts.join(''));

test('伏せ字は冪等で、伏せた後の文に規則に当たる箇所を残さない', async () => {
  await fc.assert(fc.property(secretish, text => {
    const once = redactText(text, settings);
    expect(findSecrets(once.text, settings)).toEqual([]);
    expect(redactText(once.text, settings).text).toBe(once.text);
  }), options);
}, timeout);

test('空白で区切った既知の形式の鍵は、どの文の中でも平文で残らない', async () => {
  const key = fc.tuple(fc.constantFrom('sk-ant-', 'ghp_', 'glpat-', 'xoxb-', 'sk_live_'), alnum).map(([head, body]) => head + body);
  await fc.assert(fc.property(memoText(40), key, memoText(40), (before, value, after) => {
    const text = `${before} ${value} ${after}`;
    expect(redactText(text, settings).text).not.toContain(value);
  }), options);
}, timeout);
