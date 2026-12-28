//! A Durable Object, a queue, a cron event, a service binding, and two requests at the same time.

use worker::{
    Batch, DurableObjects, Error, Kv, ObjectContext, Queue, Request, Response, Scheduled, Service, Value, Worker, fetch_all,
};

fn main() {
    Worker::new()
        .fetch(handle)
        .scheduled(tick)
        .queue(consume)
        .object("Counter", count, ring)
        .run();
}

fn handle(request: Request) -> Response {
    match route(&request) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

fn route(request: &Request) -> Result<Response, Error> {
    if let Some(name) = request.path().strip_prefix("/counters/") {
        return DurableObjects::new("COUNTERS").fetch(name, request);
    }
    match request.path() {
        "/jobs" => {
            Queue::new("JOBS").send(&request.body[..])?;
            Ok(Response::text(202, "queued"))
        }
        "/service" => Service::new("OTHER").fetch(request),
        "/both" => {
            let requests = [Request::get("https://one.example/"), Request::get("https://two.example/")];
            let mut out = String::new();
            for response in fetch_all(&requests)?.into_iter() {
                out.push_str(&String::from_utf8_lossy(&response?.body[..]));
            }
            Ok(Response::text(200, &out))
        }
        // Only a Durable Object has storage of its own.
        "/outside" => {
            ObjectContext { name: String::new() }.get("count")?;
            Ok(Response::text(200, "found"))
        }
        _ => Ok(Response::text(404, "no such page")),
    }
}

/// POST adds one, and logs it. GET gives the count. PUT sets an alarm for the time in its body.
fn count(object: &ObjectContext, request: Request) -> Response {
    match counted(object, &request) {
        Ok(text) => Response::text(200, &text),
        Err(error) => Response::text(500, &error.0),
    }
}

fn counted(object: &ObjectContext, request: &Request) -> Result<String, Error> {
    let mut count = match object.get("count")? {
        Some(bytes) => String::from_utf8_lossy(&bytes[..]).parse::<u64>().unwrap_or(0),
        None => 0,
    };
    object.sql("CREATE TABLE IF NOT EXISTS log (count INTEGER, method TEXT)", &[])?;
    if request.method == "POST" {
        if count >= i64::MAX as u64 {
            return Err(Error(String::from("the counter has reached the SQL integer limit")));
        }
        count += 1;
        object.put("count", count.to_string().as_bytes())?;
        object.sql("INSERT INTO log VALUES (?, ?)", &[Value::Integer(count as i64), Value::Text(request.method.clone())])?;
    }
    if request.method == "PUT" {
        let time = String::from_utf8_lossy(&request.body[..]).parse::<u64>().unwrap_or(0);
        object.set_alarm(time)?;
    }
    let logged = object.sql("SELECT count, method FROM log", &[])?.rows.len();
    Ok(format!("{} {count} {logged}", object.name))
}

fn ring(object: &ObjectContext) -> Result<(), Error> {
    object.delete("count")?;
    Kv::new("SEEN").put("alarm", object.name.as_bytes())
}

fn tick(event: Scheduled) -> Result<(), Error> {
    if event.cron == "bad" {
        return Err(Error(String::from("a bad cron")));
    }
    Kv::new("SEEN").put("cron", format!("{} {}", event.cron, event.time).as_bytes())
}

fn consume(batch: Batch) -> Result<(), Error> {
    for message in batch.messages.iter() {
        match String::from_utf8_lossy(&message.body[..]).into_owned().as_str() {
            "later" if message.attempts == 1 => message.retry(0)?,
            "done" => message.ack()?,
            "bad" => return Err(Error(String::from("a bad message"))),
            body => Kv::new("SEEN").put(&format!("job:{body}"), message.attempts.to_string().as_bytes())?,
        }
    }
    Ok(())
}
