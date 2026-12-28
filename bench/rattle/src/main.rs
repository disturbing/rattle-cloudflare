use worker::{Error, Json, JsonRef, Kv, Request, Response, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    match route(&request) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

fn route(request: &Request) -> Result<Response, Error> {
    match request.path() {
        "/hello" => Ok(Response::text(200, "Hello, World!")),
        "/json" => match totals(&request.body) {
            Ok(answer) => Ok(Response::json(200, &answer)),
            Err(_) => Ok(Response::text(400, "invalid orders")),
        },
        "/primes" => Ok(Response::text(200, &primes(1_000_000).to_string())),
        "/mandelbrot" => Ok(Response::text(200, &mandelbrot(200, 100).to_string())),
        "/kv" => match Kv::new("BENCH").get("value")? {
            Some(value) => Ok(Response::new(200, "text/plain", value)),
            None => Ok(Response::text(404, "no value")),
        },
        _ => Ok(Response::text(404, "no such page")),
    }
}

fn wrong() -> Error {
    Error(String::from("not a list of orders"))
}

/// What each customer spent, by name.
fn totals(body: &Vec<u8>) -> Result<String, Error> {
    let source = String::from_utf8_lossy(&body[..]);
    let input = JsonRef::parse(&source)?;
    let Some(JsonRef::List(orders)) = input.get("orders") else {
        return Err(wrong());
    };
    let mut spent: Vec<(String, i64)> = Vec::new();
    let mut total = 0i64;
    for order in orders.iter() {
        let customer = order.get("customer").and_then(|name| name.as_text()).ok_or_else(wrong)?;
        let Some(JsonRef::List(items)) = order.get("items") else {
            return Err(wrong());
        };
        let mut cents = 0i64;
        for item in items.iter() {
            let quantity = item.get("quantity").and_then(|number| number.as_i64()).ok_or_else(wrong)?;
            let price = item.get("cents").and_then(|number| number.as_i64()).ok_or_else(wrong)?;
            let subtotal = quantity.checked_mul(price).ok_or_else(wrong)?;
            cents = cents.checked_add(subtotal).ok_or_else(wrong)?;
        }
        total = total.checked_add(cents).ok_or_else(wrong)?;
        spent.push((String::from(customer), cents));
    }
    // Sorted orders put each customer's purchases together in response order.
    spent.sort();
    let mut customers: Vec<(String, i64)> = Vec::new();
    for (name, cents) in spent.into_iter() {
        if let Some((previous, balance)) = customers.last_mut() {
            if *previous == name {
                *balance = balance.checked_add(cents).ok_or_else(wrong)?;
                continue;
            }
        }
        customers.push((name, cents));
    }
    let mut list = Vec::new();
    for (name, cents) in customers.iter() {
        list.push(Json::object(vec![("name", Json::text(name)), ("cents", Json::int(*cents))]));
    }
    Ok(Json::object(vec![
        ("orders", Json::int(orders.len() as i64)),
        ("cents", Json::int(total)),
        ("customers", Json::List(list)),
    ])
    .write())
}

fn primes(limit: usize) -> u32 {
    let mut composite = vec![0u8; limit];
    let mut count = 0u32;
    let mut n = 2usize;
    while let Some(mark) = composite.get(n) {
        if *mark == 0 {
            count = count.saturating_add(1);
            // Past the root there is nothing to cross out, and n * n might not fit in 32 bits.
            let mut multiple = n.checked_mul(n).unwrap_or(limit);
            while let Some(slot) = composite.get_mut(multiple) {
                *slot = 1;
                multiple += n;
            }
        }
        n += 1;
    }
    count
}

fn mandelbrot(size: u32, most: u32) -> u32 {
    let mut inside = 0u32;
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
                inside = inside.saturating_add(1);
            }
        }
    }
    inside
}
