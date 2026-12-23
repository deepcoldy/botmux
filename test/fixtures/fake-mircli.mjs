#!/usr/bin/env node
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const readArg = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
appendFileSync(process.env.FAKE_MIRCLI_LOG, JSON.stringify({
  prompt: readArg('-p'),
  systemPrompt: readArg('--append-system-prompt'),
}) + '\n');
console.log('fake mir response');
