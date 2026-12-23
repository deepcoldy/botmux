import { describe, expect, it } from 'vitest';
import { parseDeploymentValidationConfig } from '../src/core/deployment-validation-config.js';

const validProvider = {
  id: 'business',
  suiteFile: '/srv/business/predeploy.mjs',
  runner: ['/usr/local/bin/bun'],
  cwd: '/srv/business',
};

function parse(raw: unknown) {
  return parseDeploymentValidationConfig(raw);
}

describe('parseDeploymentValidationConfig — strict host gate configuration', () => {
  it('treats an absent deploymentValidation section as unconfigured', () => {
    expect(parse(undefined)).toBeUndefined();
  });

  it('accepts an empty provider list as a configured-but-inert gate', () => {
    expect(parse({ providers: [] })).toEqual({ providers: [] });
  });

  it('applies the documented defaults to a minimal provider', () => {
    expect(parse({ providers: [validProvider] })).toEqual({
      providers: [{
        id: 'business',
        suiteFile: '/srv/business/predeploy.mjs',
        runner: ['/usr/local/bin/bun'],
        cwd: '/srv/business',
        required: true,
        timeoutMs: 900_000,
        parameters: {},
        inputFiles: [],
      }],
    });
  });

  it('preserves explicit optional-provider settings', () => {
    const config = parse({
      providers: [{
        ...validProvider,
        id: 'advisory',
        required: false,
        timeoutMs: 12_345,
        parameters: { fixture: '/private/fixtures.json', retries: 2 },
        inputFiles: ['/private/fixtures.json', '/private/helper.mjs'],
      }],
    });
    expect(config?.providers[0]).toMatchObject({
      id: 'advisory', required: false, timeoutMs: 12_345,
      parameters: { fixture: '/private/fixtures.json', retries: 2 },
      inputFiles: ['/private/fixtures.json', '/private/helper.mjs'],
    });
  });

  it('accepts an explicit short claim handoff window without enabling it by default', () => {
    expect(parse({ providers: [validProvider] })).not.toHaveProperty('reuseClaimForMs');
    expect(parse({ providers: [validProvider], reuseClaimForMs: 120_000 })).toMatchObject({ reuseClaimForMs: 120_000 });
  });

  it.each([
    ['top-level unknown key', { providers: [], unexpected: true }],
    ['negative claim window', { providers: [], reuseClaimForMs: -1 }],
    ['fractional claim window', { providers: [], reuseClaimForMs: 1.5 }],
    ['unbounded claim window', { providers: [], reuseClaimForMs: 300_001 }],
    ['claim window as string', { providers: [], reuseClaimForMs: '120000' }],
    ['providers is not an array', { providers: {} }],
    ['more than eight providers', { providers: Array.from({ length: 9 }, (_, i) => ({ ...validProvider, id: `p${i}` })) }],
    ['provider unknown key', { providers: [{ ...validProvider, extra: 1 }] }],
    ['id with uppercase', { providers: [{ ...validProvider, id: 'Business' }] }],
    ['id starting with a digit', { providers: [{ ...validProvider, id: '1business' }] }],
    ['id too long', { providers: [{ ...validProvider, id: 'a'.repeat(97) }] }],
    ['duplicate ids', { providers: [validProvider, { ...validProvider, cwd: '/srv/other' }] }],
    ['relative suiteFile', { providers: [{ ...validProvider, suiteFile: 'predeploy.mjs' }] }],
    ['empty suiteFile', { providers: [{ ...validProvider, suiteFile: '' }] }],
    ['NUL in suiteFile', { providers: [{ ...validProvider, suiteFile: '/tmp/a\0b.mjs' }] }],
    ['relative cwd', { providers: [{ ...validProvider, cwd: 'business' }] }],
    ['empty runner array', { providers: [{ ...validProvider, runner: [] }] }],
    ['runner with empty argument', { providers: [{ ...validProvider, runner: [''] }] }],
    ['runner with non-string argument', { providers: [{ ...validProvider, runner: ['/bin/bun', 3] }] }],
    ['too many runner arguments', { providers: [{ ...validProvider, runner: Array.from({ length: 17 }, (_, i) => `/bin/a${i}`) }] }],
    ['required is not boolean', { providers: [{ ...validProvider, required: 'yes' }] }],
    ['timeout zero', { providers: [{ ...validProvider, timeoutMs: 0 }] }],
    ['timeout negative', { providers: [{ ...validProvider, timeoutMs: -1 }] }],
    ['timeout fractional', { providers: [{ ...validProvider, timeoutMs: 1.5 }] }],
    ['timeout above two hours', { providers: [{ ...validProvider, timeoutMs: 7_200_001 }] }],
    ['timeout as string', { providers: [{ ...validProvider, timeoutMs: '900000' }] }],
    ['parameters is an array', { providers: [{ ...validProvider, parameters: [] }] }],
    ['parameters over 128KiB', { providers: [{ ...validProvider, parameters: { blob: 'x'.repeat(132_000) } }] }],
    ['inputFiles not an array', { providers: [{ ...validProvider, inputFiles: '/private/f.json' }] }],
    ['relative inputFile', { providers: [{ ...validProvider, inputFiles: ['fixtures.json'] }] }],
    ['inputFile with NUL', { providers: [{ ...validProvider, inputFiles: ['/tmp/a\0'] }] }],
    ['more than 256 inputFiles', { providers: [{ ...validProvider, inputFiles: Array.from({ length: 257 }, (_, i) => `/tmp/f${i}`) }] }],
  ])('rejects malformed configuration: %s', (_label, raw) => {
    expect(() => parse(raw)).toThrow('deployment_validation_config_invalid');
  });

  it('does not mutate the caller-supplied provider arrays', () => {
    const runner = ['/usr/local/bin/bun'];
    const inputFiles = ['/private/f.json'];
    const raw = { providers: [{ ...validProvider, runner, inputFiles }] };
    const parsed = parse(raw);
    expect(parsed?.providers[0]?.runner).not.toBe(runner);
    expect(parsed?.providers[0]?.inputFiles).not.toBe(inputFiles);
    expect(raw.providers[0].runner).toEqual(['/usr/local/bin/bun']);
  });

  it('validates explicit Bot configuration inputs without replacing strict file inputs',()=>{
    const input={path:'/fixture/bots.json',primaryAppId:'cli_primary',testAppId:'cli_test'};
    const result=parse({providers:[{...validProvider,botConfigInputs:[input],inputFiles:['/fixture/script.mjs']}]});
    expect(result?.providers[0]?.botConfigInputs).toEqual([input]);
    expect(result?.providers[0]?.botConfigInputs?.[0]).not.toBe(input);
    for(const entries of [[{...input,path:'relative'}],[{...input,primaryAppId:'bad'}],[{...input,testAppId:'cli_primary'}],
      [input,input],[{...input,extra:true}],Array.from({length:9},(_,i)=>({...input,path:'/fixture/'+i}))])
      expect(()=>parse({providers:[{...validProvider,botConfigInputs:entries}]})).toThrow('deployment_validation_config_invalid');
    expect(()=>parse({providers:[{...validProvider,botConfigInputs:[input],inputFiles:[input.path]}]})).toThrow('deployment_validation_config_invalid');
  });
});
