import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('Nginx refreshes Docker service addresses dynamically', () => {
  const nginx = read('../deploy/nginx.conf');
  const upstream = read('../deploy/active-upstream.conf');

  assert.match(nginx, /resolver 127\\.0\\.0\\.11 valid=10s ipv6=off;/);
  assert.match(nginx, /resolver_timeout 5s;/);
  assert.match(nginx, /proxy_pass http:\\/\\/auth_backend;/);
  assert.match(upstream, /zone auth_backend 64k;/);
  assert.match(upstream, /server auth-blue:3000 resolve;/);
});

for (const script of ['../deploy/update.sh', '../deploy/rollback.sh']) {
  test(`${script} keeps dynamic resolution when switching slots`, () => {
    const source = read(script);
    assert.match(source, /zone auth_backend 64k;/);
    assert.match(source, /server \\$target:3000 resolve;/);
    assert.match(source, /grep -q 'auth-blue:3000'/);
    execFileSync('sh', ['-n', fileURLToPath(new URL(script, import.meta.url))]);
  });
}
