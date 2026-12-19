import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

export const fixture = name => JSON.parse(readFileSync(new URL('../fixtures/' + name, import.meta.url)));
export const stream = rows => Readable.from(rows.map(r => JSON.stringify(r) + '\n'));
export const ids = report => report.findings.map(f => f.id);

export function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kvbreak-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name, value) => {
    const path = join(dir, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
}

export function cli(...args) {
  const result = spawnSync(process.execPath, ['dist/cli.js', ...args], {
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}
