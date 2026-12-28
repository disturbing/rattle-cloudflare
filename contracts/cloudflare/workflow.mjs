import { WorkflowEntrypoint } from 'cloudflare:workers';

// A fresh receipt inside the callback distinguishes a replay from a new reservation.
export class AssumptionWorkflow extends WorkflowEntrypoint {
  async run(_event, step) {
    const receipt = await step.do('reserve', async () => crypto.randomUUID());
    const paid = await step.waitForEvent('payment', { type: 'paid', timeout: '1 minute' });
    return { receipt, payment: paid.payload.cents };
  }
}

// Cloudflare buffers events sent before waitForEvent. A subscription opened
// after create/restart can miss the transition. Read the persisted result instead.
async function pay(instance, cents, deadline) {
  await instance.sendEvent({ type: 'paid', payload: { cents } });
  for (let polls = 0; polls < 100 && !deadline.aborted; polls++) {
    const state = await instance.status();
    if (state.status === 'complete') return state.output;
    if (['errored', 'terminated'].includes(state.status)) break;
  }
  throw new Error('Completion unavailable');
}

export async function probeWorkflow(env) {
  let instance;
  let phase = 'creating the instance';
  try {
    instance = await env.FLOW.create({ id: crypto.randomUUID() });
    const deadline = AbortSignal.timeout(30_000);
    phase = 'recording the first payment';
    const first = await pay(instance, 100, deadline);
    if (first?.payment !== 100 || typeof first.receipt !== 'string' || !first.receipt) {
      return { status: 'contradicted', detail: 'The first run lost the payment or reservation receipt.' };
    }
    phase = 'restarting at payment';
    await instance.restart({ from: { name: 'payment', type: 'waitForEvent' } });
    phase = 'recording the second payment';
    const second = await pay(instance, 200, deadline);
    if (second?.payment !== 200) {
      return { status: 'contradicted', detail: 'The payment wait returned an unexpected payload.' };
    }
    if (second.receipt !== first.receipt) {
      return { status: 'contradicted', detail: 'Restarting at payment changed the reservation receipt.' };
    }
    return { status: 'passed', detail: 'Restarting at payment reused the reservation and accepted a new payment.' };
  } catch {
    return { status: 'unavailable', detail: 'Workflow unavailable while ' + phase + '.' };
  } finally {
    // Preserve a counterexample even if cleanup fails. Workflow retention still applies.
    try {
      await instance?.delete();
    } catch {
      console.warn('Workflow probe cleanup failed.');
    }
  }
}
