//! GET /users/NAME reads a user from KV, PUT /users/NAME writes one, and both answer with JSON.

use worker::{Kv, Request, Response, fetch, fetch_manual, request_cf};

pub fn handle(request: Request) -> Response {
    if request.path() == "/location" {
        return match location() {
            Ok(response) => response,
            Err(error) => failed(500, &error.0),
        };
    }
    if request.path() == "/proxy" || request.path() == "/redirect" {
        let upstream = Request::get("https://upstream.example/hello");
        let result = if request.path() == "/redirect" { fetch_manual(&upstream) } else { fetch(&upstream) };
        return match result {
            Ok(response) => response,
            Err(error) => failed(502, &error.0),
        };
    }
    let Some(name) = request.path().strip_prefix("/users/") else {
        return failed(404, "no such page");
    };
    let users = Kv::new("USERS");
    match request.method.as_str() {
        "GET" => match users.get(name) {
            Ok(Some(value)) => user(name, &value),
            Ok(None) => failed(404, "no such user"),
            Err(error) => failed(500, &error.0),
        },
        "PUT" => match users.put(name, &request.body[..]) {
            Ok(()) => user(name, &request.body),
            Err(error) => failed(500, &error.0),
        },
        _ => failed(405, "GET or PUT"),
    }
}

fn location() -> Result<Response, worker::Error> {
    let country = optional(request_cf("country")?);
    let city = optional(request_cf("city")?);
    Ok(Response::json(200, &format!("{{\"country\":{},\"city\":{}}}", country, city)))
}

fn optional(value: Option<String>) -> String {
    match value {
        Some(text) => quoted(&text),
        None => String::from("null"),
    }
}

fn user(name: &str, value: &Vec<u8>) -> Response {
    let value = String::from_utf8_lossy(&value[..]).into_owned();
    Response::json(200, &format!("{{\"name\":{},\"bio\":{}}}", quoted(name), quoted(&value)))
}

fn failed(status: u16, why: &str) -> Response {
    Response::json(status, &format!("{{\"error\":{}}}", quoted(why)))
}

/// A JSON string.
fn quoted(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c if (c as u32) < 32 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
