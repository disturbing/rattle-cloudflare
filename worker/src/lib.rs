//! Cloudflare Workers for Rattle: the request, the response, variables, KV, R2, D1 and fetch.
//! Calls block; the host suspends the program while it waits. `runtime/host.mjs` has the format.

mod d1;
mod r2;
mod wire;

pub use d1::{D1, Rows, Value};
pub use r2::{Object, R2};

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
}

impl Response {
    pub fn new(status: u16, content_type: &str, body: Vec<u8>) -> Response {
        let headers = vec![(String::from("content-type"), String::from(content_type))];
        Response { status, headers, body }
    }

    pub fn text(status: u16, body: &str) -> Response {
        Response::new(status, "text/plain; charset=utf-8", body.as_bytes().to_vec())
    }

    pub fn json(status: u16, body: &str) -> Response {
        Response::new(status, "application/json", body.as_bytes().to_vec())
    }
}

/// A variable or a secret, by name. One that is JSON is given as its text.
pub fn variable(name: &str) -> Result<Option<String>, Error> {
    match wire::call(6, &[name.as_bytes()])? {
        Some(fields) => Ok(Some(text(fields.into_iter().next()))),
        None => Ok(None),
    }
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

    pub fn delete(&self, key: &str) -> Result<(), Error> {
        wire::call(4, &[self.binding.as_bytes(), key.as_bytes()])?;
        Ok(())
    }
}

/// Sends a request, and waits for the whole response.
pub fn fetch(request: &Request) -> Result<Response, Error> {
    let mut fields: Vec<&[u8]> = vec![request.method.as_bytes(), request.url.as_bytes(), &request.body[..]];
    push_headers(&mut fields, &request.headers);
    let reply = wire::call(5, &fields[..])?;
    let mut reply = reply.unwrap_or(Vec::new()).into_iter();
    let status = match text(reply.next()).parse::<u16>() {
        Ok(status) => status,
        Err(_) => return Err(Error(String::from("a response without a status"))),
    };
    let body = reply.next().unwrap_or(Vec::new());
    Ok(Response { status, headers: headers(reply), body })
}

/// Answers the request that this program was started for.
pub fn serve(handler: fn(Request) -> Response) {
    let fields = wire::call(0, &[]).expect("the host gives the request");
    let mut fields = fields.unwrap_or(Vec::new()).into_iter();
    let method = text(fields.next());
    let url = text(fields.next());
    let body = fields.next().unwrap_or(Vec::new());
    let response = handler(Request { method, url, headers: headers(fields), body });
    let status = response.status.to_string();
    let mut fields: Vec<&[u8]> = vec![status.as_bytes(), &response.body[..]];
    push_headers(&mut fields, &response.headers);
    wire::call(1, &fields[..]).expect("the host takes the response");
}

fn text(field: Option<Vec<u8>>) -> String {
    match String::from_utf8(field.unwrap_or(Vec::new())) {
        Ok(text) => text,
        Err(_) => String::new(),
    }
}

fn headers(mut fields: std::vec::IntoIter<Vec<u8>>) -> Headers {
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
