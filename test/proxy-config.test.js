import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('Nginx config gives the dynamic upstream its Docker DNS resolver', () => {
  const nginx = read('../deploy/nginx.conf');
  const upstream = read('../deploy/active-upstream.conf');

  assert.ok(nginx.includes('proxy_pass http://auth_backend;'));
  assert.ok(upstream.includes('zone auth_backend 64k;'));
  assert.ok(upstream.includes('resolver 127.0.0.11 valid=10s ipv6=off;'));
  assert.ok(upstream.includes('resolver_timeout 5s;'));
  assert.ok(upstream.includes('server auth-blue:3000 resolve;'));
});

for (const script of ['../deploy/update.sh', '../deploy/rollback.sh']) {
  test(`${script} keeps the resolver inside the generated upstream block`, () => {
    const source = read(script);
    assert.ok(source.includes('zone auth_backend 64k;'));
    assert.ok(source.includes('resolver 127.0.0.11 valid=10s ipv6=off;'));
    assert.ok(source.includes('resolver_timeout 5s;'));
    assert.ok(source.includes('server $target:3000 resolve;'));
    assert.ok(source.includes("grep -q 'auth-blue:3000'"));
    execFileSync('sh', ['-n', fileURLToPath(new URL(script, import.meta.url))]);
  });
}
