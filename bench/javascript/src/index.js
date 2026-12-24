export default {
  async fetch(request, env) {
    switch (new URL(request.url).pathname) {
      case '/hello': return new Response('Hello, World!');
      case '/json': return Response.json(totals(await request.json()));
      case '/primes': return new Response(String(primes(1_000_000)));
      case '/mandelbrot': return new Response(String(mandelbrot(200, 100)));
      case '/kv': return new Response(await env.BENCH.get('value', 'arrayBuffer'));
      default: return new Response('no such page', { status: 404 });
    }
  },
};

// What each customer spent, by name.
function totals({ orders }) {
  const spent = new Map();
  let total = 0;
  for (const { customer, items } of orders) {
    let cents = 0;
    for (const item of items) cents += item.quantity * item.cents;
    total += cents;
    spent.set(customer, (spent.get(customer) ?? 0) + cents);
  }
  const customers = [...spent].map(([name, cents]) => ({ name, cents })).sort((a, b) => (a.name < b.name ? -1 : 1));
  return { orders: orders.length, cents: total, customers };
}

function primes(limit) {
  const composite = new Uint8Array(limit);
  let count = 0;
  for (let n = 2; n < limit; n++) {
    if (composite[n] === 0) {
      count++;
      for (let multiple = n <= limit / n ? n * n : limit; multiple < limit; multiple += n) composite[multiple] = 1;
    }
  }
  return count;
}

function mandelbrot(size, most) {
  let inside = 0;
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const cx = 3 * column / size - 2, cy = 3 * row / size - 1.5;
      let x = 0, y = 0, step = 0;
      while (step < most && x * x + y * y <= 4) {
        const next = x * x - y * y + cx;
        y = 2 * x * y + cy;
        x = next;
        step++;
      }
      if (step === most) inside++;
    }
  }
  return inside;
}
