//! Each path is a Durable Object of its own. POST runs the lines of the body as one batch. A line may end with `|` and an integer
//! for its `?`. PUT runs the body as one `sql`. GET names the tables, and how many rows each has.

// Test-only entry points. A Worker that runs whatever SQL it is told to must never be deployed.
use worker::{DurableObjects, Error, ObjectContext, Request, Response, Value, Worker};

fn main() {
    Worker::new().fetch(handle).object("Tables", tables, ring).run();
}

fn handle(request: Request) -> Response {
    match DurableObjects::new("TABLES").fetch(request.path(), &request) {
        Ok(response) => response,
        Err(error) => Response::text(502, &error.0),
    }
}

fn tables(object: &ObjectContext, request: Request) -> Response {
    match run(object, &request) {
        Ok(text) => Response::text(200, &text),
        Err(error) => Response::text(500, &error.0),
    }
}

fn run(object: &ObjectContext, request: &Request) -> Result<String, Error> {
    let body = String::from_utf8_lossy(&request.body[..]).into_owned();
    if request.method == "PUT" {
        object.sql(&body, &[])?;
        return Ok(String::from("done"));
    }
    if request.method == "POST" {
        let mut statements: Vec<(&str, Vec<Value>)> = Vec::new();
        for line in body.lines() {
            match line.split_once('|') {
                Some((sql, value)) => match value.parse::<i64>() {
                    Ok(value) => statements.push((sql, vec![Value::Integer(value)])),
                    Err(_) => return Err(Error(String::from("not an integer"))),
                },
                None => statements.push((line, Vec::new())),
            }
        }
        object.batch(&statements[..])?;
        return Ok(String::from("done"));
    }
    let mut found = Vec::new();
    for row in object.sql("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name", &[])?.rows.iter() {
        if let Some(Value::Text(name)) = row.first() {
            if let Some(Value::Integer(count)) = object.sql(&format!("SELECT count(*) FROM {name}"), &[])?.rows.first().and_then(|row| row.first()) {
                found.push(format!("{name} {count}"));
            }
        }
    }
    Ok(found.join(", "))
}

fn ring(_object: &ObjectContext) -> Result<(), Error> {
    Ok(())
}
