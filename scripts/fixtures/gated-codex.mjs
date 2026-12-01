#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const { TIER_ARGS_FILE: argsFile, TIER_RELEASE_FILE: release, TIER_FAKE_CODEX: fake } = process.env;
const args = process.argv.slice(2);
const staging = argsFile + '.tmp';
writeFileSync(staging, JSON.stringify(args.slice(0, args.indexOf('--'))));
renameSync(staging, argsFile);

const deadline = Date.now() + 40_000;
while (!existsSync(release)) {
  if (Date.now() >= deadline) throw new Error('Timed out waiting for the stand to release Codex');
  await delay(50);
}

const result = spawnSync(fake, args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
