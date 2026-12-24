use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use worker::{Context, Env, Request, Response, Result, event};

#[event(fetch)]
async fn fetch(mut request: Request, env: Env, _context: Context) -> Result<Response> {
    match request.path().as_str() {
        "/hello" => Response::ok("Hello, World!"),
        "/json" => {
            let input: Input = serde_json::from_slice(&request.bytes().await?)?;
            Response::from_json(&totals(input))
        }
        "/primes" => Response::ok(primes(1_000_000).to_string()),
        "/mandelbrot" => Response::ok(mandelbrot(200, 100).to_string()),
        "/kv" => match env.kv("BENCH")?.get("value").bytes().await? {
            Some(value) => Response::from_bytes(value),
            None => Response::error("no value", 404),
        },
        _ => Response::error("no such page", 404),
    }
}

#[derive(Deserialize)]
struct Input {
    orders: Vec<Order>,
}

#[derive(Deserialize)]
struct Order {
    customer: String,
    items: Vec<Item>,
}

#[derive(Deserialize)]
struct Item {
    quantity: i64,
    cents: i64,
}

#[derive(Serialize)]
struct Output {
    orders: usize,
    cents: i64,
    customers: Vec<Customer>,
}

#[derive(Serialize)]
struct Customer {
    name: String,
    cents: i64,
}

/// What each customer spent, by name.
fn totals(input: Input) -> Output {
    let orders = input.orders.len();
    let mut spent: HashMap<String, i64> = HashMap::new();
    let mut total = 0;
    for order in input.orders {
        let cents: i64 = order.items.iter().map(|item| item.quantity * item.cents).sum();
        total += cents;
        *spent.entry(order.customer).or_insert(0) += cents;
    }
    let mut customers: Vec<Customer> = spent.into_iter().map(|(name, cents)| Customer { name, cents }).collect();
    customers.sort_by(|a, b| a.name.cmp(&b.name));
    Output { orders, cents: total, customers }
}

fn primes(limit: usize) -> u32 {
    let mut composite = vec![0u8; limit];
    let mut count = 0;
    let mut n = 2;
    while n < limit {
        if composite[n] == 0 {
            count += 1;
            // Past the root there is nothing to cross out, and n * n might not fit in 32 bits.
            let mut multiple = if n <= limit / n { n * n } else { limit };
            while multiple < limit {
                composite[multiple] = 1;
                multiple += n;
            }
        }
        n += 1;
    }
    count
}

fn mandelbrot(size: u32, most: u32) -> u32 {
    let mut inside = 0;
    for row in 0..size {
        for column in 0..size {
            let cx = 3.0 * (column as f64) / (size as f64) - 2.0;
            let cy = 3.0 * (row as f64) / (size as f64) - 1.5;
            let mut x = 0.0f64;
            let mut y = 0.0f64;
            let mut step = 0;
            while step < most && x * x + y * y <= 4.0 {
                let next = x * x - y * y + cx;
                y = 2.0 * x * y + cy;
                x = next;
                step += 1;
            }
            if step == most {
                inside += 1;
            }
        }
    }
    inside
}
