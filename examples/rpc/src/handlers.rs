//! Methods that other Workers call, and calls of them.

use worker::{
    Answer, Arguments, Binding, Body, DurableObjects, Error, Json, ObjectContext, Request, Response, Scheduled, StreamedResponse,
    Worker, fetch, fetch_streamed, variable, wait_until,
};

pub fn worker() -> Worker {
    Worker::new()
        .fetch(handle)
        .scheduled(tick)
        .method("default", "add", add)
        .method("default", "reverse", reverse)
        .method("default", "echo", echo)
        .method("default", "bundle", bundle)
        .method("default", "relay", relay)
        .method_with_references("default", "forward", forward)
        .method("default", "shout", shout)
        .method("default", "same", same)
        .method("default", "report", report)
        .method("default", "fail", fail)
        .method("default", "noted", noted)
        .method("default", "slow", slow)
        .method("default", "download", download)
        .method("Admin", "whoami", whoami)
        .object("Counter", count, ring)
        .object_method("Counter", "increment", increment)
}

fn tick(event: Scheduled) -> Result<(), Error> {
    wait_until(note, "lost".as_bytes().to_vec());
    if event.cron == "bad" { Err(Error(String::from("no such cron"))) } else { Ok(()) }
}

fn add(arguments: Arguments) -> Result<Answer, Error> {
    let sum = arguments.int(0)?.checked_add(arguments.int(1)?).ok_or_else(|| Error(String::from("sum out of range")))?;
    Ok(Answer::Json(Json::int(sum)))
}

fn forward(_arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::Reference(0))
}

fn reverse(arguments: Arguments) -> Result<Answer, Error> {
    let mut bytes = Vec::from(arguments.bytes(0)?);
    bytes.reverse();
    Ok(Answer::Bytes(bytes))
}

/// The arguments as they come, with how many bytes the ones in the first argument's `file` are.
fn echo(arguments: Arguments) -> Result<Answer, Error> {
    let mut size = Json::Null;
    if let Some(first) = arguments.get(0) {
        if let Some(file) = first.get("file") {
            if let Some(bytes) = arguments.blob(file) {
                size = Json::int(bytes.len() as i64);
            }
        }
    }
    Ok(Answer::Json(Json::object(vec![("values", Json::List(arguments.values)), ("file", size)])))
}

/// Return the arguments in a list, keeping nested bytes as Uint8Arrays for the caller.
fn bundle(arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::JsonWithBytes(Json::List(arguments.values), arguments.blobs))
}

/// Call another method and forward its reply without converting nested binary values into number arrays.
fn relay(arguments: Arguments) -> Result<Answer, Error> {
    let mut call = Binding::new("MATHS").call("bundle", arguments.values);
    for blob in arguments.blobs.into_iter() {
        call = call.blob(blob);
    }
    call.send_with_bytes()
}

/// Reads a stream in parts.
fn shout(arguments: Arguments) -> Result<Answer, Error> {
    let stream = arguments.stream(0)?;
    let mut all = Vec::new();
    while let Some(part) = stream.next()? {
        all.extend_from_slice(&part[..]);
    }
    Ok(Answer::Bytes(String::from_utf8_lossy(&all[..]).to_uppercase().into_bytes()))
}

/// Gives a stream on without reading it.
fn same(arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::Stream(arguments.stream(0)?))
}

fn report(arguments: Arguments) -> Result<Answer, Error> {
    let title = arguments.text(0)?.as_bytes().to_vec();
    Ok(Answer::Response(Response::written(200, "text/plain", write_report, title)))
}

fn write_report(body: &Body, title: Vec<u8>) -> Result<(), Error> {
    body.write(&title[..])?;
    body.write(": all well".as_bytes())
}

fn fail(_arguments: Arguments) -> Result<Answer, Error> {
    Err(Error(String::from("out of paper")))
}

/// A request to the log server, whose address is a variable.
fn log(what: &str) -> Result<Request, Error> {
    let address = variable("LOG")?.unwrap_or(String::new());
    Ok(Request::get(&format!("{address}{what}")))
}

fn open() -> Result<StreamedResponse, Error> {
    fetch_streamed(&log("open")?)
}

/// Work for after the answer: tells a log server.
fn note(what: Vec<u8>) -> Result<(), Error> {
    let what = String::from_utf8_lossy(&what[..]).into_owned();
    if what == "lost" {
        return Err(Error(String::from("this note is lost")));
    }
    fetch(&log(&what)?)?;
    Ok(())
}

/// Answers before the note is taken, even if the answer is an error.
fn noted(arguments: Arguments) -> Result<Answer, Error> {
    let what = arguments.text(0)?;
    wait_until(note, what.as_bytes().to_vec());
    if what == "failed" { Err(Error(String::from("failed, but noted"))) } else { Ok(Answer::Json(Json::Bool(true))) }
}

fn slow(_arguments: Arguments) -> Result<Answer, Error> {
    wait_until(note, "after-call".as_bytes().to_vec());
    note("hold-call".as_bytes().to_vec())?;
    Ok(Answer::Json(Json::Null))
}

/// A body that is still arriving when this returns.
fn download(_arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::Stream(fetch_streamed(&log("parts")?)?.body))
}

fn endless(body: &Body, _nothing: Vec<u8>) -> Result<(), Error> {
    loop {
        body.write("more".as_bytes())?;
    }
}

/// The props come from the binding, so a caller can't claim another role.
fn whoami(arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::Json(arguments.props))
}

fn increment(context: &ObjectContext, arguments: Arguments) -> Result<Answer, Error> {
    let stored = context.get("count")?.unwrap_or(Vec::new());
    let old = String::from_utf8_lossy(&stored[..]).parse::<i64>().unwrap_or(0);
    let count = old.checked_add(arguments.int(0)?).ok_or_else(|| Error(String::from("count out of range")))?;
    context.put("count", count.to_string().as_bytes())?;
    Ok(Answer::Json(Json::object(vec![("name", Json::text(&context.name)), ("count", Json::int(count))])))
}

fn count(_context: &ObjectContext, _request: Request) -> Response {
    Response::text(200, "a counter")
}

fn ring(_context: &ObjectContext) -> Result<(), Error> {
    Ok(())
}

fn handle(request: Request) -> Response {
    let text = |what: &str| what.as_bytes().to_vec();
    match request.path() {
        "/notes" => {
            wait_until(note, text("first"));
            wait_until(note, text("lost"));
            return Response::text(200, "all").then(note, text("second")).then(note, text("third"));
        }
        // The caller leaves while this waits for the log server.
        "/slow" => {
            wait_until(note, text("after-fetch"));
            return Response::text(200, if note(text("hold-fetch")).is_ok() { "held" } else { "not held" });
        }
        "/endless" => return Response::written(200, "text/plain", endless, Vec::new()).then(note, text("after-endless")),
        // More than the six connections that an event may have, of which it reads none.
        "/heads" => {
            for _ in 0..8 {
                match open() {
                    Ok(response) => { let _ = response.body.cancel(); }
                    Err(error) => return Response::text(500, &error.0),
                }
            }
            return Response::text(200, "eight");
        }
        _ => {}
    }
    match route(&request) {
        Ok(value) => Response::json(200, &value.write()),
        Err(error) => Response::text(500, &error.0),
    }
}

fn route(request: &Request) -> Result<Json, Error> {
    let maths = Binding::new("MATHS");
    match request.path() {
        "/add" => maths.call("add", vec![Json::int(20), Json::int(22)]).json(),
        "/reverse" => {
            let bytes = Json::object(vec![("$bytes", Json::int(0))]);
            match maths.call("reverse", vec![bytes]).blob(request.body.clone()).send()? {
                Answer::Bytes(bytes) => Ok(Json::text(&String::from_utf8_lossy(&bytes[..]))),
                _ => Err(Error(String::from("these are no bytes"))),
            }
        }
        "/fail" => maths.call("fail", vec![]).json(),
        "/whoami" => Binding::new("ADMIN").call("whoami", vec![]).json(),
        "/count" => DurableObjects::new("COUNTERS").call("from-rattle", "increment", vec![Json::int(2)]).json(),
        _ => Err(Error(String::from("no such page"))),
    }
}
