import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('missing OBS provisioning displays setup instructions instead of importing a missing module', async () => {
  const [page, controller, deployment] = await Promise.all([
    readFile(new URL('../site/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/main.js', import.meta.url), 'utf8'),
    readFile(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8')
  ]);

  assert.match(page, /id="setup-required"/);
  assert.match(page, /https:\/\/spotify\.bigstorageparty\.synology\.me\//);
  assert.match(page, /copy the private OBS Browser Source URL/i);
  assert.match(controller, /Showing setup instructions/);
  assert.match(controller, /fetch\(localConfigUrl/);
  assert.doesNotMatch(controller, /import\('\.\.\/config\.local\.js'\)/);
  assert.match(deployment, /cp site\/setup-required\.css dist\/setup-required\.css/);
});
