import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { parseBytedcliCustomCommandPath } from '../../core/bytedcli-custom-commands.js';
import { resolveBytedcliCustomCommandRule, type BytedcliCustomCommandRule, type BytedcliOperationPolicy,
  type BytedcliOperationRule } from '../../core/bytedcli-operation-policy-config.js';
import { BotFieldTitle } from './bot-profile-ui.js';
import { useT } from './react-hooks.js';
import { afterNextPaint } from './deferred-task.js';
import {BytedcliCommandDeclarationEditor,type BytedcliDeclarationFields} from './bytedcli-command-declaration-editor.js';
import {bytedcliDeclaredEffectSummary} from '../../core/bytedcli-command-declaration.js';
import {BYTEDCLI_COMMAND_DISCOVERY_SCHEMA, type BytedcliCommandDiscovery} from '../../core/bytedcli-command-discovery-protocol.js';

/** Custom paths are persisted through the same validated policy save path. */
export function BytedcliCommandRuleEditor(props: {
  botPolicy?: BytedcliOperationPolicy | null;
  globalPolicy?: BytedcliOperationPolicy;
  disabled: boolean;
  supported: boolean;
  declarationsSupported?: boolean;
  discoverySupported?: boolean;
  onDiscover?(path: readonly string[], signal: AbortSignal): Promise<BytedcliCommandDiscovery>;
  errorText?: string;
  children(actions: {disabled: boolean; edit(path: readonly string[]): void; remove(path: readonly string[]): void}): ReactNode;
  onSave(previousPath: readonly string[] | undefined, command: BytedcliCustomCommandRule | undefined): Promise<boolean>;
}) {
  const tr = useT(), formId = useId();
  const [open, setOpen] = useState(false), [draft, setDraft] = useState('');
  const [previousPath, setPreviousPath] = useState<readonly string[]>();
  const [rule, setRule] = useState<BytedcliOperationRule>('actor');
  const [initialCommand,setInitialCommand]=useState<BytedcliCustomCommandRule>();
  const [declaration,setDeclaration]=useState<BytedcliDeclarationFields|undefined>({});
  const [saving, setSaving] = useState(false), [failed, setFailed] = useState(false);
  const [discovering, setDiscovering] = useState(false), [discovery, setDiscovery] = useState<BytedcliCommandDiscovery>();
  const [discoveryError, setDiscoveryError] = useState<string>(), [declarationRevision, setDeclarationRevision] = useState(0);
  const discoveryController = useRef<AbortController | undefined>(undefined);
  const submitting = useRef(false), restoreFocus = useRef(false), addButton = useRef<HTMLButtonElement>(null);
  // Last command path that parsed successfully. A ref (not derived state) so it
  // survives an empty/invalid intermediate draft where the rendered path is
  // momentarily undefined; without it a reset cannot see the path actually moved.
  const lastValidPathKey = useRef<string | undefined>(undefined);
  // Whether THIS open form session has ever carried a substantial declaration.
  // Latching (not derived from the current draft) so an invalid intermediate
  // declaration — e.g. a duplicated flag that makes the editor emit undefined —
  // cannot make a path change forget that read/parameters were already chosen.
  const substantialBoundRef = useRef(false);
  const commands = props.botPolicy?.customCommands ?? [];
  const locked = props.disabled || !props.supported || saving;
  // A declaration is "substantial" once it carries a closed schema or a
  // classification other than the conservative unknown floor. Such a declaration
  // belongs to the command path it was authored on and cannot ride a path edit.
  const isSubstantialDeclaration = (value: BytedcliDeclarationFields | undefined): boolean =>
    !!value && (value.effect !== undefined && value.effect !== 'unknown'
      || !!value.parameters && (value.parameters.flags.length > 0 || value.parameters.positionals.length > 0));
  // Latch whenever the live draft becomes substantial for the open session.
  useEffect(() => {
    if (open && isSubstantialDeclaration(declaration)) substantialBoundRef.current = true;
  }, [open, declaration]);
  let path: readonly string[] | undefined, validation: 'invalid' | 'registered' | 'duplicate' | undefined;
  if (draft.trim()) {
    try {
      const words = draft.trim().split(/\s+/);
      if (words[0] === 'bytedcli') words.shift();
      path = parseBytedcliCustomCommandPath(words);
      if (commands.some(row => row.path.join(' ') === path!.join(' ') && row.path.join(' ') !== previousPath?.join(' '))) validation = 'duplicate';
    } catch (error) { validation = (error as Error).message === 'registered_command' ? 'registered' : 'invalid'; }
  }
  const nextCommand=path&&declaration?{path,rule,...declaration}:undefined;
  const unchanged = commands.some(row => row.path.join(' ') === previousPath?.join(' ') && JSON.stringify(row)===JSON.stringify(nextCommand));
  const canSave = !locked && !discovering && !!nextCommand && !validation && !unchanged;
  const previewPolicy = path && props.globalPolicy ? {...(props.botPolicy ?? props.globalPolicy), customCommands: [
    ...commands.filter(row => row.path.join(' ') !== previousPath?.join(' ')), {path, rule,...declaration},
  ]} : undefined;
  const effective = path && !validation && previewPolicy && props.globalPolicy
    ? resolveBytedcliCustomCommandRule(['--site', 'cn', ...path], props.globalPolicy, previewPolicy) : undefined;
  useEffect(() => {
    if (!open && !locked && restoreFocus.current) return afterNextPaint(() => {
      if (!addButton.current || addButton.current.disabled) return;
      restoreFocus.current = false;
      addButton.current.focus();
    });
  }, [open, locked]);
  useEffect(() => () => discoveryController.current?.abort(), []);

  function cancelDiscovery(): void {
    discoveryController.current?.abort(); discoveryController.current = undefined;
    setDiscovering(false); setDiscovery(undefined); setDiscoveryError(undefined);
  }
  async function discover(): Promise<void> {
    if (locked || discovering || !path || validation || !props.discoverySupported || !props.onDiscover) return;
    const controller = new AbortController(), expectedPath = path.join(' ');
    discoveryController.current = controller; setDiscovering(true); setDiscovery(undefined); setDiscoveryError(undefined);
    try {
      const result = await props.onDiscover(path, controller.signal);
      if (controller.signal.aborted || discoveryController.current !== controller) return;
      if (result?.schema !== BYTEDCLI_COMMAND_DISCOVERY_SCHEMA || result.path?.join(' ') !== expectedPath) throw Error('invalid_help');
      // Imported parameters replace only this draft; classification must be reviewed again.
      setInitialCommand({path, rule, parameters: result.parameters, effect: 'unknown'});
      setDeclaration({parameters: result.parameters, effect: 'unknown'}); setDeclarationRevision(value => value + 1);
      setDiscovery(result);
    } catch (error) {
      if (controller.signal.aborted || discoveryController.current !== controller) return;
      const code = (error as Error)?.message;
      setDiscoveryError(['command_not_found', 'command_group', 'invalid_help', 'timeout', 'output_limit', 'busy'].includes(code) ? code : 'discovery_unavailable');
    } finally {
      if (discoveryController.current === controller) {discoveryController.current = undefined; setDiscovering(false);}
    }
  }

  function close(): void {
    cancelDiscovery();
    restoreFocus.current = true;
    setOpen(false); setDraft(''); setPreviousPath(undefined); setRule('actor'); setFailed(false);
    setDeclaration({});setInitialCommand(undefined);
    lastValidPathKey.current = undefined;
    substantialBoundRef.current = false;
  }
  function edit(path?: readonly string[]): void {
    if (locked || open) return;
    setDraft(path?.join(' ') ?? ''); setPreviousPath(path);
    const command=commands.find(row => row.path.join(' ') === path?.join(' '))
      ??props.globalPolicy?.customCommands?.find(row=>row.path.join(' ')===path?.join(' '));
    setRule(command?.rule ?? 'actor');setInitialCommand(command);
    setDeclaration({...(command?.parameters?{parameters:command.parameters}:{}),...(command?.effect!==undefined?{effect:command.effect}:{})});
    lastValidPathKey.current = path?.join(' ');
    substantialBoundRef.current = isSubstantialDeclaration(
      {...(command?.parameters?{parameters:command.parameters}:{}),...(command?.effect!==undefined?{effect:command.effect}:{})});
    setFailed(false); setOpen(true);
  }
  /** Single interception point for every path edit, regardless of whether the
   * declaration came from discovery, an existing command, or a hand-built draft.
   * Comparison uses the last successfully parsed path (a ref), so an
   * empty/invalid intermediate draft that momentarily yields no path cannot
   * erase the fact that the eventual valid path is different. Moving a
   * substantial declaration onto different path words resets it to an explicit
   * unknown floor and remounts the editor. */
  function onPathChange(nextDraft: string): void {
    cancelDiscovery();
    let nextPath: readonly string[] | undefined;
    try {
      const words = nextDraft.trim().split(/\s+/);
      if (words[0] === 'bytedcli') words.shift();
      if (words.length) nextPath = parseBytedcliCustomCommandPath(words);
    } catch { /* invalid draft keeps the input; save stays disabled via validation */ }
    const nextPathKey = nextPath?.join(' ');
    const previousPathKey = lastValidPathKey.current;
    // Use the latched bound flag rather than the current draft's parseability:
    // an invalid parameter draft temporarily emits no declaration, but the
    // session still holds the read/schema chosen earlier and must not keep it.
    if (nextPathKey && previousPathKey && nextPathKey !== previousPathKey && substantialBoundRef.current) {
      setDeclaration({ effect: 'unknown' });
      setInitialCommand(undefined);
      setDeclarationRevision(value => value + 1);
      substantialBoundRef.current = false;
    }
    if (nextPathKey) lastValidPathKey.current = nextPathKey;
    setDraft(nextDraft);
  }
  async function persist(previous: readonly string[] | undefined, next: BytedcliCustomCommandRule | undefined): Promise<void> {
    if (locked || submitting.current) return;
    submitting.current = true; setSaving(true); setFailed(false);
    try {
      if (await props.onSave(previous, next)) close();
      else setFailed(true);
    } catch { setFailed(true); }
    finally { submitting.current = false; setSaving(false); }
  }

  return <div className="bd-command-rule-editor">
    <div className="actions">
      <button type="button" data-action="bytedcli-rule-add" ref={addButton} disabled={locked || open}
        aria-expanded={open} aria-controls={formId} onClick={() => edit()}>{tr('botDefaults.bytedcliRuleAdd')}</button>
    </div>
    {!props.supported ? <p className="bd-section-note">{tr('botDefaults.bytedcliRuleUnsupported')}</p> : null}
    {open ? <form id={formId} className="bd-command-rule-form" data-action="bytedcli-rule-form"
      onSubmit={event => { event.preventDefault(); if (canSave) void persist(previousPath, nextCommand!); }}>
      <h4 className="bd-subsection-title">{tr(previousPath ? 'botDefaults.bytedcliRuleEdit' : 'botDefaults.bytedcliRuleAdd')}</h4>
      <p className="bd-section-note">{tr('botDefaults.bytedcliRuleHelp')}</p>
      <div className="bd-command-rule-fields">
        <label>
          <BotFieldTitle>{tr('botDefaults.bytedcliRulePath')}</BotFieldTitle>
          <input type="text" data-action="bytedcli-rule-command" autoFocus value={draft} disabled={locked} maxLength={512}
            aria-invalid={!!validation} aria-describedby={`${formId}-path-help`} placeholder={tr('botDefaults.bytedcliRulePathPlaceholder')}
            onChange={event => onPathChange(event.currentTarget.value)} />
        </label>
        <label>
          <BotFieldTitle>{tr('botDefaults.bytedcliPolicyOverride')}</BotFieldTitle>
          <select data-action="bytedcli-rule-identity" value={rule} disabled={locked}
            onChange={event => setRule(event.currentTarget.value as BytedcliOperationRule)}>
            {(['machine', 'actor', 'deny'] as const).map(value => <option key={value} value={value}>{tr(`botDefaults.bytedcliPolicyRule.${value}`)}</option>)}
          </select>
        </label>
      </div>
      <p className="bd-section-note" id={`${formId}-path-help`}>{tr('botDefaults.bytedcliRulePathHelp')}</p>
      {validation ? <p role="alert" data-action="bytedcli-rule-validation">{tr(`botDefaults.bytedcliRuleValidation.${validation}`)}</p> : null}
      <div className="actions">
        <button type="button" data-action="bytedcli-rule-discover" disabled={locked || discovering || !path || !!validation || !props.discoverySupported}
          onClick={() => discover()}>{tr(discovering ? 'botDefaults.bytedcliDiscovery.loading' : 'botDefaults.bytedcliDiscovery.action')}</button>
      </div>
      <p className="bd-section-note">{tr(props.discoverySupported ? 'botDefaults.bytedcliDiscovery.help' : 'botDefaults.bytedcliDiscovery.unsupported')}</p>
      {discoveryError ? <p role="alert" data-action="bytedcli-rule-discovery-error">{tr(`botDefaults.bytedcliDiscovery.error.${discoveryError}`)}</p> : null}
      {discovery ? <div className="bd-command-discovery-result" role="status" data-action="bytedcli-rule-discovery-result">
        <p>{tr('botDefaults.bytedcliDiscovery.success')} <code>bytedcli {discovery.path.join(' ')}</code> · {discovery.cliVersion}</p>
        {discovery.description ? <p>{discovery.description}</p> : null}
        <p>{tr('botDefaults.bytedcliDiscovery.constraints')}</p>
        {discovery.warnings.length ? <ul>{discovery.warnings.map((warning, index) => <li key={index}>
          {warning.parameter ? <><code>{warning.parameter}</code>: </> : null}{tr(`botDefaults.bytedcliDiscovery.warning.${warning.code}`)}
        </li>)}</ul> : null}
      </div> : null}
      <BytedcliCommandDeclarationEditor key={declarationRevision} initial={initialCommand} disabled={locked || discovering} supported={props.declarationsSupported===true} onChange={setDeclaration}/>
      {effective ? <div className="bd-command-rule-preview" data-action="bytedcli-rule-preview" aria-live="polite"
        data-effect={bytedcliDeclaredEffectSummary([...props.globalPolicy?.customCommands?.filter(row=>path&&row.path.every((word,i)=>path[i]===word))??[],...(nextCommand?[nextCommand]:[])])}
        data-identity={effective.identity} data-enabled={effective.enabled}>
        <code>bytedcli {path!.join(' ')} …</code>
        <p>{tr('botDefaults.bytedcliPolicyEffective')}: {tr(`botDefaults.bytedcliPolicyRule.${effective.enabled ? effective.identity : 'deny'}`)}</p>
        <p>{tr(nextCommand?.effect&&nextCommand.effect!=='unknown'?'botDefaults.bytedcliParameters.classifiedHelp':'botDefaults.bytedcliRuleUnknownHelp')}</p>
      </div> : null}
      {failed ? <p role="alert" data-action="bytedcli-rule-error">{props.errorText ?? tr('botDefaults.bytedcliRuleFailed')}</p> : null}
      <div className="actions">
        <button type="submit" className="primary" data-action="bytedcli-rule-save" disabled={!canSave}>{tr('botDefaults.bytedcliRuleSave')}</button>
        <button type="button" data-action="bytedcli-rule-cancel" disabled={locked} onClick={() => { if (!locked) close(); }}>{tr('botDefaults.bytedcliRuleCancel')}</button>
      </div>
    </form> : failed ? <p role="alert" data-action="bytedcli-rule-error">{props.errorText ?? tr('botDefaults.bytedcliRuleFailed')}</p> : null}
    {props.children({disabled: locked || open, edit, remove: path => void persist(path, undefined)})}
  </div>;
}
