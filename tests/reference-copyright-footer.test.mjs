import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('company dossier pages end with an all-rights-reserved notice', () => {
  const dossier = read('components/reference/CompanyDossier.tsx');
  const footer = dossier.match(/<footer className="ap-footer"[\s\S]*?<\/footer>/)?.[0];
  assert.ok(footer, 'dossier must render an ap-footer after the tabs');
  assert.ok(dossier.indexOf('<CompanyTabs') < dossier.indexOf('<footer className="ap-footer"'), 'footer sits below all tab panels');
  assert.match(footer, /reference\.detail\.copyrightOwn/);
  assert.match(footer, /copyrightYear\(\)/);
});

test('copyright notice is bilingual and names the author', () => {
  const i18n = read('lib/i18n.ts');
  const entry = i18n.match(/"reference\.detail\.copyrightOwn":\s*\{[\s\S]*?\},/)?.[0];
  assert.ok(entry);
  assert.match(entry, /zh: "© \{year\} 滕君 版权所有/);
  assert.match(entry, /en: "© \{year\} Teng Jun\. All rights reserved/);
});

test('footer uses the shared Apple reference tokens', () => {
  const css = read('app/globals.css');
  const rule = css.match(/\.ap-footer \{[\s\S]*?\}/)?.[0];
  assert.ok(rule);
  assert.match(rule, /var\(--ap-tertiary\)/);
  assert.match(rule, /font-size: 12px/);
});
