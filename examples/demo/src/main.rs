//! A public demo: a page, and a small API for it. Nothing that a visitor writes is stored, or shown to anyone else.

mod tally;
mod words;

use std::io::Write;
use worker::{DurableObjects, Error, Json, RateLimit, Request, Response, Stream, Worker, request_cf};

const MOST_QUERY: usize = 2000;

fn main() {
    Worker::new()
        .fetch_streamed(handle)
        .object("Tally", tally::answer, tally::no_alarm)
        .run();
}

/// A body comes as a stream, which this never reads, so a large one costs nothing.
fn handle(request: Request, _body: Stream) -> Response {
    let response = match route(&request) {
        Ok(response) => response,
        Err(error) => failed(&error),
    };
    guarded(response)
}

fn route(request: &Request) -> Result<Response, Error> {
    let path = request.path();
    if path.starts_with("/api/") && !RateLimit::new("VISITORS").allows(&network(request))? {
        return Ok(problem(429, "too many requests, so wait a minute"));
    }
    match (request.method.as_str(), path) {
        ("GET" | "HEAD", "/") => Ok(file("text/html; charset=utf-8", include_str!("page.html"))),
        ("GET" | "HEAD", "/style.css") => Ok(file("text/css; charset=utf-8", include_str!("style.css"))),
        ("GET" | "HEAD", "/page.js") => Ok(file("text/javascript; charset=utf-8", include_str!("page.js"))),
        ("GET", "/api/visit") => visit(),
        ("GET", "/api/words") => Ok(count_words(&request.url)),
        ("GET", "/api/votes") => DurableObjects::new("TALLY").fetch("all", &Request::get("https://tally/")),
        ("POST", _) => match path.strip_prefix("/api/votes/") {
            Some(choice) if tally::CHOICES.contains(&choice) => {
                let mut vote = Request::get(&format!("https://tally/{choice}"));
                vote.method = String::from("POST");
                DurableObjects::new("TALLY").fetch("all", &vote)
            }
            _ => Ok(problem(404, "no such page")),
        },
        _ => Ok(problem(404, "no such page")),
    }
}

/// What Cloudflare says about the request that is being answered.
fn visit() -> Result<Response, Error> {
    let mut members = Vec::new();
    let fields = [
        ("country", "country"),
        ("dataCenter", "colo"),
        ("protocol", "httpProtocol"),
    ];
    for (name, field) in fields {
        let value = match request_cf(field)? {
            Some(value) => Json::text(&value),
            None => Json::Null,
        };
        members.push((name, value));
    }
    Ok(Response::json(200, &Json::object(members).write()))
}

fn count_words(url: &str) -> Response {
    let query = match url.split_once('?') {
        Some((_, query)) => query,
        None => "",
    };
    if query.len() > MOST_QUERY {
        return problem(414, "that text is too long");
    }
    match query.strip_prefix("text=").and_then(words::decode) {
        Some(text) => Response::json(200, &words::count(&text).write()),
        None => problem(400, "expected ?text= and URL-encoded UTF-8"),
    }
}

/// Whom to count requests for. Someone with IPv6 usually has a whole /64, so its first four groups stand for all of it.
fn network(request: &Request) -> String {
    let address = match request.headers.iter().find(|(name, _)| name == "cf-connecting-ip") {
        Some((_, address)) => address.as_str(),
        None => return String::from("unknown"),
    };
    if !address.contains(':') {
        return String::from(address);
    }
    let start = match address.split_once("::") {
        Some((start, _)) => start,
        None => address,
    };
    let groups: Vec<&str> = start.split(':').take(4).collect();
    groups.join(":")
}

fn file(content_type: &str, text: &str) -> Response {
    let mut response = Response::new(200, content_type, text.as_bytes().to_vec());
    add(&mut response, "cache-control", "public, max-age=300");
    response
}

/// The reason is for the log, not for the visitor.
pub fn failed(error: &Error) -> Response {
    // Unlike `eprintln!`, this can't panic.
    let _ = writeln!(std::io::stderr(), "{}", error.0);
    problem(500, "something went wrong")
}

pub fn problem(status: u16, message: &str) -> Response {
    Response::json(status, &Json::object(vec![("error", Json::text(message))]).write())
}

/// The page may use its own files and API, and nothing else.
fn guarded(mut response: Response) -> Response {
    add(
        &mut response,
        "content-security-policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    add(&mut response, "x-content-type-options", "nosniff");
    add(&mut response, "referrer-policy", "no-referrer");
    response
}

fn add(response: &mut Response, name: &str, value: &str) {
    response.headers.push((String::from(name), String::from(value)));
}
