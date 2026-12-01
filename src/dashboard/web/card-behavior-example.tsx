import { useState } from 'react';
import { useT } from './react-hooks.js';

type Scenario = 'current' | 'split' | 'unified' | 'reactions' | 'quiet';

export function CardBehaviorExample(props: {
  cliId: string; unified: boolean; separateStatus: boolean; reactions: boolean; activity: boolean;
  nativeCot: boolean; tools: boolean; pinStatus: boolean;
}) {
  const tr = useT();
  const [scenario, setScenario] = useState<Scenario>('current');
  const current = scenario === 'current';
  // These examples describe an ordinary Feishu turn with a single final answer.
  // The quiet preset leaves the answer mode untouched.
  const unified = current || scenario === 'quiet' ? props.unified : scenario === 'unified';
  const status = current ? props.separateStatus : scenario === 'split' || scenario === 'unified';
  const reactions = !status && (current ? props.reactions : scenario === 'reactions');
  const process = scenario !== 'quiet' && (current ? props.activity : true);
  const native = unified ? current && props.nativeCot : process;
  const earlyReply = unified && !native;
  const tool = current ? props.tools : true;
  const pin = status && current && props.pinStatus;
  const prompt = tr('cardExample.prompt');
  return (
    <details className="bd-card-example" data-card-example="">
      <summary>{tr('cardExample.title')}</summary>
      <p>{tr('cardExample.scope', { cli: current || scenario === 'quiet' ? props.cliId : 'claude-code' })}</p>
      <label>{tr('cardExample.scenario')}{' '}
        <select value={scenario} onChange={event => setScenario(event.currentTarget.value as Scenario)}>
          {(['current', 'split', 'unified', 'reactions', 'quiet'] as const).map(value => (
            <option key={value} value={value}>{tr(`cardExample.${value}`)}</option>
          ))}
        </select>
      </label>
      <div className="bd-card-example-stages">
        <section>
          <h4>{tr('cardExample.working')}</h4>
          <p className="bd-card-example-prompt">{prompt}{reactions && <small data-example-reaction="">{tr('cardExample.received')}</small>}</p>
          {native && <p data-example-native="">{tr('cardExample.native')}</p>}
          {status && <p data-example-status="">{tr('cardExample.status')}{pin && <small data-example-pin="">{tr('cardExample.pinned')}</small>}</p>}
          {earlyReply && <p data-example-open-reply="">{tr('cardExample.openReply')}
            {process && <small data-example-activity="">{tr('cardExample.activity')}{tool && <span data-example-tool=""> · {tr('cardExample.tool')}</span>}</small>}
          </p>}
        </section>
        <section>
          <h4>{tr('cardExample.complete')}</h4>
          {reactions && <p className="bd-card-example-prompt">{prompt}<small data-example-reaction="">{tr('cardExample.done')}</small></p>}
          <p data-example-reply={earlyReply ? 'updated' : 'new'}>
            <strong>{tr(earlyReply ? 'cardExample.updated' : 'cardExample.new')}</strong>
            {tr('cardExample.answer')}
          </p>
        </section>
      </div>
    </details>
  );
}
