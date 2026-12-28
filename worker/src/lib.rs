//! Cloudflare Workers for Rattle. The common bindings have types of their own, and `Binding` reaches every other one.
//! Calls block; the host suspends the program while it waits. `runtime/host.mjs` has the format.

mod bindings;
pub mod crypto;
mod d1;
mod dispatch;
mod events;
mod incoming;
mod json;
mod json_value;
mod later;
mod objects;
mod queues;
mod r2;
mod response;
mod rpc;
mod sockets;
mod streams;
mod wire;
mod workflows;

pub use bindings::{Ai, Answer, Binding, Cache, Call, Dispatch, DurableObjects, RateLimit, Workflows};
pub use d1::{D1, Rows, Value};
pub use events::{Worker, serve};
pub use incoming::{Email, Scheduled};
pub use json::{Json, JsonRef};
pub use later::wait_until;
pub use objects::ObjectContext;
pub use queues::{Batch, Message, Queue};
pub use r2::{Object, R2, StreamedObject};
pub use rpc::Arguments;
pub use sockets::{Socket, SocketMessage, WebSocket};
pub use streams::{Body, Connection, Stream, StreamedResponse, Tcp, fetch_streamed};
pub use workflows::{Retries, Rollback, StepError, Steps, WorkflowEvent};

/// Why the host refused a call, in its words.
#[derive(Debug)]
pub struct Error(pub String);

pub type Headers = Vec<(String, String)>;

pub struct Request {
    pub method: String,
    pub url: String,
    pub headers: Headers,
    pub body: Vec<u8>,
}

impl Request {
    pub fn get(url: &str) -> Request {
        Request { method: String::from("GET"), url: String::from(url), headers: Vec::new(), body: Vec::new() }
    }

    /// The URL's path, without its query.
    pub fn path(&self) -> &str {
        let rest = match self.url.find("://") {
            Some(at) => &self.url[at + 3..],
            None => &self.url[..],
        };
        let path = match rest.find('/') {
            Some(at) => &rest[at..],
            None => "/",
        };
        match path.find(|c: char| c == '?' || c == '#') {
            Some(at) => &path[..at],
            None => path,
        }
    }
}

pub struct Response {
    pub status: u16,
    pub headers: Headers,
    pub body: Vec<u8>,
    after: Vec<later::Job>,
    source: Source,
}

/// Where a response's body comes from.
enum Source {
    Bytes,
    Stream(Stream),
    Written(fn(&Body, Vec<u8>) -> Result<(), Error>, Vec<u8>),
}

impl Response {
    /// Passes a stream on as the body, without the program reading it.
    pub fn stream(status: u16, content_type: &str, stream: Stream) -> Response {
        let mut response = Response::new(status, content_type, Vec::new());
        response.source = Source::Stream(stream);
        response
    }

    /// Writes the body in parts, which the client gets as they are written. After an error it ends early, and on
    /// Cloudflare the client can't tell: a body that must be whole has to say its length, or have an end of its own.
    pub fn written(
        status: u16,
        content_type: &str,
        write: fn(&Body, Vec<u8>) -> Result<(), Error>,
        argument: Vec<u8>,
    ) -> Response {
        let mut response = Response::new(status, content_type, Vec::new());
        response.source = Source::Written(write, argument);
        response
    }

    /// Runs this work once the response is sent, so that the client doesn't wait for it, as `wait_until` does. It can be given
    /// more than once.
    pub fn then(mut self, work: fn(Vec<u8>) -> Result<(), Error>, argument: Vec<u8>) -> Response {
        self.after.push(later::Job { work, argument });
        self
    }

    pub fn json(status: u16, body: &str) -> Response {
        Response::new(status, "application/json", body.as_bytes().to_vec())
    }
}

fn optional_text(operation: u8, name: &str) -> Result<Option<String>, Error> {
    match wire::call(operation, &[name.as_bytes()])? {
        Some(fields) => Ok(Some(text(fields.into_iter().next()))),
        None => Ok(None),
    }
}

/// A variable or a secret, by name. One that is JSON is given as its text.
pub fn variable(name: &str) -> Result<Option<String>, Error> {
    optional_text(6, name)
}

/// A string field of the current incoming request's `cf` object, such as "country" or "city".
/// Absent outside a request, when the field is unavailable, or when its value is not a string.
pub fn request_cf(name: &str) -> Result<Option<String>, Error> {
    optional_text(53, name)
}

/// Let Cloudflare send this request to the origin on an uncaught handler failure.
/// Use only on routes that can safely bypass this Worker. Consumed bodies cannot be replayed.
pub fn pass_through_on_exception() -> Result<(), Error> {
    wire::call(55, &[])?;
    Ok(())
}

/// A KV namespace, by the name of its binding.
pub struct Kv {
    binding: String,
}

impl Kv {
    pub fn new(binding: &str) -> Kv {
        Kv { binding: String::from(binding) }
    }

    pub fn get(&self, key: &str) -> Result<Option<Vec<u8>>, Error> {
        match wire::call(2, &[self.binding.as_bytes(), key.as_bytes()])? {
            Some(fields) => Ok(fields.into_iter().next()),
            None => Ok(None),
        }
    }

    pub fn put(&self, key: &str, value: &[u8]) -> Result<(), Error> {
        wire::call(3, &[self.binding.as_bytes(), key.as_bytes(), value])?;
        Ok(())
    }

    /// Some of the keys that start so. Give an empty cursor first, and then the last list's until that is empty.
    pub fn list(&self, prefix: &str, cursor: &str) -> Result<Keys, Error> {
        keys(wire::call(29, &[self.binding.as_bytes(), prefix.as_bytes(), cursor.as_bytes()])?)
    }

    pub fn delete(&self, key: &str) -> Result<(), Error> {
        wire::call(4, &[self.binding.as_bytes(), key.as_bytes()])?;
        Ok(())
    }
}

/// Some of the keys of a KV namespace or an R2 bucket.
pub struct Keys {
    pub keys: Vec<String>,
    /// Empty if there are no more.
    pub cursor: String,
}

fn keys(reply: Option<Vec<Vec<u8>>>) -> Result<Keys, Error> {
    let mut fields = reply.unwrap_or(Vec::new()).into_iter();
    let cursor = text(fields.next());
    let mut keys = Vec::new();
    while let Some(key) = fields.next() {
        keys.push(text(Some(key)));
    }
    Ok(Keys { keys, cursor })
}

/// Run a JavaScript module with a Worker Loader. The child gets only the
/// request you pass. It has no parent bindings and no outbound network.
pub struct WorkerLoader {
    binding: String,
}

impl WorkerLoader {
    pub fn new(binding: &str) -> WorkerLoader {
        WorkerLoader { binding: String::from(binding) }
    }

    pub fn fetch(&self, date: &str, source: &str, request: &Request) -> Result<Response, Error> {
        let mut fields = vec![self.binding.as_bytes(), date.as_bytes(), source.as_bytes()];
        push_request(&mut fields, request);
        response(wire::call(58, &fields[..])?)
    }
}

/// Another Worker, by the name of its service binding.
pub struct Service {
    binding: String,
}

impl Service {
    pub fn new(binding: &str) -> Service {
        Service { binding: String::from(binding) }
    }

    pub fn fetch(&self, request: &Request) -> Result<Response, Error> {
        let mut fields = vec![self.binding.as_bytes()];
        push_request(&mut fields, request);
        response(wire::call(12, &fields[..])?)
    }
}

/// Sends a request, following redirects, and waits for the whole response.
pub fn fetch(request: &Request) -> Result<Response, Error> {
    fetch_with(5, request)
}

/// Why `fetch_within` gives no response.
#[derive(Debug)]
pub enum FetchError {
    /// The time ran out, and the request was aborted.
    TimedOut,
    /// Anything else, such as a network error or a time limit out of range.
    Failed(Error),
}

/// `fetch` within a time limit, from 1 to 2,147,483,647 milliseconds. It covers the response's head and its whole body.
pub fn fetch_within(request: &Request, milliseconds: u32) -> Result<Response, FetchError> {
    let limit = milliseconds.to_string();
    let mut fields = vec![limit.as_bytes()];
    push_request(&mut fields, request);
    let reply = match wire::call(66, &fields[..]) {
        Ok(Some(reply)) => response(Some(reply)),
        Ok(None) => return Err(FetchError::TimedOut),
        Err(error) => Err(error),
    };
    match reply {
        Ok(response) => Ok(response),
        Err(error) => Err(FetchError::Failed(error)),
    }
}

/// Sends a request without following redirects. Inspect the returned status and Location header.
pub fn fetch_manual(request: &Request) -> Result<Response, Error> {
    fetch_with(52, request)
}

fn fetch_with(operation: u8, request: &Request) -> Result<Response, Error> {
    let mut fields = Vec::new();
    push_request(&mut fields, request);
    response(wire::call(operation, &fields[..])?)
}

/// Sends all the requests at the same time, and waits for every response. They are in the requests' order.
pub fn fetch_all(requests: &[Request]) -> Result<Vec<Result<Response, Error>>, Error> {
    let mut calls = Vec::new();
    for request in requests.iter() {
        let mut fields = Vec::new();
        push_request(&mut fields, request);
        calls.push(wire::encode(5, &fields[..]));
    }
    let mut responses = Vec::new();
    for reply in wire::call_all(&calls)?.into_iter() {
        responses.push(match reply {
            Ok(reply) => response(reply),
            Err(error) => Err(error),
        });
    }
    Ok(responses)
}

type Fields = std::vec::IntoIter<Vec<u8>>;

fn response(reply: Option<Vec<Vec<u8>>>) -> Result<Response, Error> {
    let mut reply = reply.unwrap_or(Vec::new()).into_iter();
    let status = match text(reply.next()).parse::<u16>() {
        Ok(status) => status,
        Err(_) => return Err(Error(String::from("a response without a status"))),
    };
    let body = reply.next().unwrap_or(Vec::new());
    Ok(Response { status, headers: headers(reply), body, after: Vec::new(), source: Source::Bytes })
}

fn request(mut fields: Fields) -> Request {
    let method = text(fields.next());
    let url = text(fields.next());
    let body = fields.next().unwrap_or(Vec::new());
    Request { method, url, headers: headers(fields), body }
}

fn push_request<'a>(fields: &mut Vec<&'a [u8]>, request: &'a Request) {
    fields.push(request.method.as_bytes());
    fields.push(request.url.as_bytes());
    fields.push(&request.body[..]);
    push_headers(fields, &request.headers);
}

fn text(field: Option<Vec<u8>>) -> String {
    match String::from_utf8(field.unwrap_or(Vec::new())) {
        Ok(text) => text,
        Err(_) => String::new(),
    }
}

fn headers(mut fields: Fields) -> Headers {
    let mut headers = Vec::new();
    while let Some(name) = fields.next() {
        headers.push((text(Some(name)), text(fields.next())));
    }
    headers
}

fn push_headers<'a>(fields: &mut Vec<&'a [u8]>, headers: &'a Headers) {
    for (name, value) in headers.iter() {
        fields.push(name.as_bytes());
        fields.push(value.as_bytes());
    }
}
