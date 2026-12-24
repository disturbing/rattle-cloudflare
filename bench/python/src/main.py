import json
from urllib.parse import urlparse

from workers import Response, WorkerEntrypoint


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        match urlparse(request.url).path:
            case "/hello":
                return Response("Hello, World!")
            case "/json":
                output = totals(json.loads(await request.text()))
                return Response(json.dumps(output, separators=(",", ":")), headers={"content-type": "application/json"})
            case "/primes":
                return Response(str(primes(1_000_000)))
            case "/mandelbrot":
                return Response(str(mandelbrot(200, 100)))
            case "/kv":
                return Response(await self.env.BENCH.get("value"))
            case _:
                return Response("no such page", status=404)


def totals(data):
    """What each customer spent, by name."""
    spent, total = {}, 0
    for order in data["orders"]:
        cents = sum(item["quantity"] * item["cents"] for item in order["items"])
        total += cents
        spent[order["customer"]] = spent.get(order["customer"], 0) + cents
    customers = [{"name": name, "cents": cents} for name, cents in sorted(spent.items())]
    return {"orders": len(data["orders"]), "cents": total, "customers": customers}


def primes(limit):
    composite = bytearray(limit)
    count = 0
    for n in range(2, limit):
        if not composite[n]:
            count += 1
            for multiple in range(n * n if n <= limit // n else limit, limit, n):
                composite[multiple] = 1
    return count


def mandelbrot(size, most):
    inside = 0
    for row in range(size):
        for column in range(size):
            cx, cy = 3 * column / size - 2, 3 * row / size - 1.5
            x = y = 0.0
            step = 0
            while step < most and x * x + y * y <= 4:
                x, y = x * x - y * y + cx, 2 * x * y + cy
                step += 1
            if step == most:
                inside += 1
    return inside
