// What is asked of every Worker, and the one right answer. The input is made by a fixed rule, so it is the same on every run.
const customers = ['Ada', 'Barbara', 'Claude', 'Dorothy', 'Edsger', 'Frances', 'Grace', 'Hedy', 'Ivan', 'Joan'];
const orders = Array.from({ length: 100 }, (_, id) => ({
  id,
  customer: customers[(id * 7) % 10],
  items: Array.from({ length: 1 + (id % 5) }, (_, item) => ({
    sku: `SKU-${id}-${item}`, name: `Item "${item}" of order ${id}`, quantity: 1 + ((id + item) % 4), cents: 199 + ((id * 137 + item * 911) % 5000),
  })),
}));
const spent = {};
for (const { customer, items } of orders) for (const { quantity, cents } of items) spent[customer] = (spent[customer] ?? 0) + quantity * cents;
export const value = 'v'.repeat(1024);
export const languages = ['javascript', 'rattle', 'rust', 'go', 'python'];

export const workloads = {
  hello: { path: '/hello', answer: 'Hello, World!' },
  kv: { path: '/kv', answer: value },
  json: {
    path: '/json',
    body: JSON.stringify({ orders }),
    answer: JSON.stringify({
      orders: orders.length,
      cents: Object.values(spent).reduce((a, b) => a + b),
      customers: Object.keys(spent).sort().map((name) => ({ name, cents: spent[name] })),
    }),
  },
  primes: { path: '/primes', answer: '78498' },
  mandelbrot: { path: '/mandelbrot', answer: null }, // Set by the first Worker asked: the others have to agree.
};

export async function check(name, ask) {
  for (const [workload, wanted] of Object.entries(workloads)) {
    const reply = await ask(wanted), text = await reply.text();
    wanted.answer ??= text;
    // The order of an object's members is free in JSON.
    const same = workload === 'json' ? sorted(text) === sorted(wanted.answer) : text === wanted.answer;
    if (reply.status !== 200 || !same) throw new Error(`${name} ${workload}: ${reply.status} ${text.slice(0, 300)}`);
  }
}
const sorted = (text) => JSON.stringify(JSON.parse(text), (_, value) => (value && !Array.isArray(value) && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value));
