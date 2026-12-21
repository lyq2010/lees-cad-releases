import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {repository, runId} from './reuse.mjs';

const temporary = new Set(['windows', 'macos', 'verified', 'ready-cos', 'ready-r2',
  'cleanup-cos', 'cleanup-r2'].map(name => 'lees-cad-' + name));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function fingerprint(tag, notes, assets) {
  const rows = assets.map(({name, size, digest}) => [name, size, digest]);
  rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256(JSON.stringify([tag, notes.replaceAll('\r\n', '\n').trim(), rows]));
}

export function publishedFingerprint({payload, files}) {
  const assets = Array.from(files, ([name, path]) => {
    const bytes = readFileSync(path);
    return {name, size: bytes.length, digest: 'sha256:' + sha256(bytes)};
  });
  return fingerprint(payload.releaseId, payload.notes, assets);
}

function api(path, method = 'GET') {
  const result = execFileSync('gh', ['api', '--method', method, `repos/${repository}/${path}`],
    {encoding: 'utf8'});
  if (method === 'GET') return JSON.parse(result);
}

export function finalize(env, request = api) {
  const id = runId(env.GITHUB_RUN_ID);
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.PUBLISH !== 'true') {
    throw new Error('Expected an official release on main');
  }
  const release = request('releases/latest');
  if (release.draft !== false || release.prerelease !== false ||
      release.assets.some(asset => asset.state !== 'uploaded') ||
      fingerprint(release.tag_name, release.body, release.assets) !== env.EXPECTED_RELEASE) {
    throw new Error('Latest GitHub release differs from the verified publication');
  }
  const manifest = release.assets.find(asset => asset.name === 'release-manifest.json');
  if (!/^sha256:[a-f0-9]{64}$/.test(manifest?.digest) ||
      manifest.digest !== env.COS_MANIFEST || manifest.digest !== env.R2_MANIFEST) {
    throw new Error('Both mirror cleanup jobs must confirm the published manifest');
  }
  console.log(`Verified ${release.tag_name}, ${release.assets.length} assets and both mirrors`);

  function inventory() {
    const page = request(`actions/runs/${id}/artifacts?per_page=100`);
    if (!Array.isArray(page.artifacts) || page.total_count !== page.artifacts.length) {
      throw new Error('Incomplete run inventory');
    }
    const items = page.artifacts.filter(row => temporary.has(row.name));
    for (const item of items) {
      if (!Number.isSafeInteger(item.id) || item.id <= 0) throw new Error('Invalid artifact ID');
      const origin = item.workflow_run ?? request(`actions/artifacts/${item.id}`).workflow_run;
      if (origin?.id !== id) throw new Error('Artifact belongs to another run');
    }
    return items;
  }

  for (const item of inventory()) {
    request(`actions/artifacts/${item.id}`, 'DELETE');
    console.log(`Removed ${item.name} (${item.id}) from run ${id}`);
  }
  if (inventory().length) throw new Error('Temporary artifacts remain in this run');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) finalize(process.env);
