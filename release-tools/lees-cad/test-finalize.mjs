import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {repository} from './reuse.mjs';
import {finalize, publishedFingerprint} from './finalize.mjs';

function fixture() {
  const files = new Map([['release-manifest.json', new URL('./public-config.json', import.meta.url)],
    ['SHA256SUMS', new URL('./verify.mjs', import.meta.url)]]);
  const payload = {releaseId: 'lees-cad-v1.0.0', notes: 'one\ntwo\n'};
  const assets = Array.from(files, ([name, path]) => {
    const bytes = readFileSync(path);
    return {name, size: bytes.length, state: 'uploaded',
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex')};
  });
  const env = {GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: '42', GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch', PUBLISH: 'true', COS_MANIFEST: assets[0].digest,
    R2_MANIFEST: assets[0].digest, EXPECTED_RELEASE: publishedFingerprint({payload, files})};
  const release = {draft: false, prerelease: false, tag_name: payload.releaseId,
    body: 'one\r\ntwo', assets: assets.reverse()};
  const page = {total_count: 8, artifacts: ['windows', 'macos', 'verified', 'ready-cos',
    'ready-r2', 'cleanup-cos', 'cleanup-r2', 'unknown'].map((suffix, index) =>
    ({name: 'lees-cad-' + suffix, id: index + 1, workflow_run: {id: 42}}))};
  const removed = [];
  function request(path, method) {
    if (path === 'releases/latest' && !method) return release;
    if (path === 'actions/runs/42/artifacts?per_page=100' && !method) return page;
    assert.equal(method, 'DELETE');
    const index = page.artifacts.findIndex(item => path === 'actions/artifacts/' + item.id);
    assert.notEqual(index, -1);
    removed.push(page.artifacts.splice(index, 1)[0].id);
    page.total_count--;
  }
  return {env, release, page, removed, request};
}

test('verified release removes only known current-run artifacts, retry is idempotent', () => {
  const {env, page, request, removed} = fixture();
  finalize(env, request);
  finalize(env, request);
  assert.deepEqual(removed, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(page.artifacts[0].name, 'lees-cad-unknown');
});

test('verification-only or unrelated run cannot start cleanup', () => {
  for (const change of [{PUBLISH: 'false'}, {GITHUB_REF: 'refs/heads/dev'},
    {GITHUB_RUN_ID: '../42'}, {GITHUB_EVENT_NAME: 'push'}, {GITHUB_REPOSITORY: 'other/repo'}]) {
    const {env} = fixture();
    let calls = 0;
    assert.throws(() => finalize({...env, ...change}, () => { calls++; }));
    assert.equal(calls, 0);
  }
});

test('all release, mirror and inventory checks precede the first deletion', () => {
  for (const change of [
    f => f.release.draft = true, f => f.release.prerelease = true,
    f => f.release.tag_name += '1', f => f.release.body += 'x',
    f => f.release.assets.pop(), f => f.release.assets[0].digest += '0',
    f => f.release.assets[0].size++, f => f.release.assets[0].state = 'new',
    f => f.env.COS_MANIFEST = '', f => f.env.R2_MANIFEST += '1',
    f => f.page.total_count++, f => f.page.artifacts[6].workflow_run.id = 41,
    f => f.page.artifacts[6].id = -1,
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => finalize(f.env, f.request));
    assert.deepEqual(f.removed, []);
  }
});

test('partial failure can resume without touching the original build or repeating publication', () => {
  const f = fixture();
  f.page.artifacts.splice(0, 2);
  f.page.total_count -= 2;
  assert.throws(() => finalize(f.env, (path, method) => {
    if (path === 'actions/artifacts/5') throw new Error('interrupted');
    return f.request(path, method);
  }), /interrupted/);
  assert.deepEqual(f.removed, [3, 4]);
  finalize(f.env, f.request);
  assert.deepEqual(f.removed, [3, 4, 5, 6, 7]);
});

test('residual artifacts fail the final check', () => {
  const f = fixture();
  assert.throws(() => finalize(f.env, (path, method) => {
    if (path !== 'actions/artifacts/5') return f.request(path, method);
  }), /remain/);
});
