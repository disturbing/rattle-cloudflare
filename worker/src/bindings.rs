//! Any binding, by the names of its methods, and short forms for some.

use crate::json::Json;
use crate::streams::Stream;
use crate::{Error, Request, Response, push_request, response, text, wire};

/// Something that has methods. Cloudflare's documentation says which: `env.AI.gateway("g").getUrl()` there is
/// `Binding::new("AI").call("gateway", vec![Json::text("g")]).call("getUrl", vec![]).send()` here.
pub struct Binding {
    place: &'static str,
    name: String,
}

impl Binding {
    pub fn new(name: &str) -> Binding {
        Binding { place: "binding", name: String::from(name) }
    }

    /// The email that this event is for: `forward`, `reply` and `setReject`.
    pub fn email() -> Binding {
        Binding { place: "email", name: String::from("email") }
    }

    /// The storage of the Durable Object that is running.
    pub fn storage() -> Binding {
        Binding { place: "storage", name: String::from("storage") }
    }

    pub(crate) fn object(binding: &str, name: &str) -> Binding {
        Binding { place: "object", name: Json::List(vec![Json::text(binding), Json::text(name)]).write() }
    }

    pub fn call(&self, method: &str, arguments: Vec<Json>) -> Call {
        self.start().call(method, arguments)
    }

    pub fn get(&self, property: &str) -> Call {
        self.start().get(property)
    }

    fn start(&self) -> Call {
        Call { place: self.place, name: self.name.clone(), steps: Vec::new(), blobs: Vec::new() }
    }
}

/// A chain of methods and properties. Nothing happens until `send` or `json`.
pub struct Call {
    place: &'static str,
    name: String,
    steps: Vec<Json>,
    blobs: Vec<Vec<u8>>,
}

/// What a method gives, of a binding or of this Worker.
pub enum Answer {
    Json(Json),
    /// An RPC reply or a result of Call::send_with_bytes(). Each `{"$bytes": n}` in the JSON refers to blob n, starting at zero.
    JsonWithBytes(Json, Vec<Vec<u8>>),
    /// Return a function or RpcTarget from the current call, by top-level argument index.
    Reference(usize),
    Bytes(Vec<u8>),
    Stream(Stream),
    Response(Response),
}

impl Call {
    pub fn call(mut self, method: &str, arguments: Vec<Json>) -> Call {
        self.steps.push(Json::object(vec![("call", Json::text(method)), ("args", Json::List(arguments))]));
        self
    }

    pub fn get(mut self, property: &str) -> Call {
        self.steps.push(Json::object(vec![("get", Json::text(property))]));
        self
    }

    /// Adds bytes. The first are `Json::object(vec![("$bytes", Json::int(0))])` in an argument, or with `$stream` a stream.
    pub fn blob(mut self, bytes: Vec<u8>) -> Call {
        self.blobs.push(bytes);
        self
    }

    pub fn send(self) -> Result<Answer, Error> {
        self.invoke(32)
    }

    /// Preserve nested binary values as Answer::JsonWithBytes. Single-key $bytes objects are reserved.
    pub fn send_with_bytes(self) -> Result<Answer, Error> {
        self.invoke(56)
    }

    fn invoke(self, operation: u8) -> Result<Answer, Error> {
        let steps = Json::List(self.steps).write();
        let mut fields: Vec<&[u8]> = vec![self.place.as_bytes(), self.name.as_bytes(), steps.as_bytes()];
        for blob in self.blobs.iter() {
            fields.push(&blob[..]);
        }
        let mut reply = wire::call(operation, &fields[..])?.unwrap_or(Vec::new()).into_iter();
        let kind = text(reply.next());
        if kind == "response" {
            return Ok(Answer::Response(response(Some(reply.collect()))?));
        }
        let value = reply.next();
        Ok(match kind.as_str() {
            "stream" => Answer::Stream(Stream::new(text(value))),
            "bytes" => Answer::Bytes(value.unwrap_or(Vec::new())),
            "json-bytes" => Answer::JsonWithBytes(Json::parse(&text(value))?, reply.collect()),
            _ => Answer::Json(Json::parse(&text(value))?),
        })
    }

    /// For a method that gives a plain value. One that gives nothing is `Json::Null`.
    pub fn json(self) -> Result<Json, Error> {
        match self.send()? {
            Answer::Json(value) => Ok(value),
            Answer::Response(response) => Json::parse(&String::from_utf8_lossy(&response.body[..])),
            _ => Err(Error(String::from("this gave bytes, not JSON"))),
        }
    }
}

/// A namespace of Durable Objects, by the name of its binding.
pub struct DurableObjects {
    binding: String,
}

impl DurableObjects {
    pub fn new(binding: &str) -> DurableObjects {
        DurableObjects { binding: String::from(binding) }
    }

    /// Sends a request to the object of this name. It is made if there is none.
    pub fn fetch(&self, name: &str, request: &Request) -> Result<Response, Error> {
        let mut fields = vec![self.binding.as_bytes(), name.as_bytes()];
        push_request(&mut fields, request);
        response(wire::call(13, &fields[..])?)
    }

    /// Calls a method of the object of this name.
    pub fn call(&self, name: &str, method: &str, arguments: Vec<Json>) -> Call {
        Binding::object(&self.binding, name).call(method, arguments)
    }
}

/// Workers AI, and models of other providers through AI Gateway.
pub struct Ai {
    binding: Binding,
}

impl Ai {
    pub fn new(binding: &str) -> Ai {
        Ai { binding: Binding::new(binding) }
    }

    /// Runs a model. The input is what the model's documentation says. A model of another provider needs a gateway.
    pub fn run(&self, model: &str, input: Json, gateway: Option<&str>) -> Result<Answer, Error> {
        let mut arguments = vec![Json::text(model), input];
        if let Some(id) = gateway {
            arguments.push(Json::object(vec![("gateway", Json::object(vec![("id", Json::text(id))]))]));
        }
        self.binding.call("run", arguments).send()
    }

    /// Runs a model whose input has `"stream": true`. Give the stream to `Response::stream` to pass it on.
    pub fn run_streamed(&self, model: &str, input: Json, gateway: Option<&str>) -> Result<Stream, Error> {
        match self.run(model, input, gateway)? {
            Answer::Stream(stream) => Ok(stream),
            _ => Err(Error(String::from("this model gave no stream"))),
        }
    }

    /// An AI Gateway: `run`, `getLog`, `patchLog` and `getUrl`.
    pub fn gateway(&self, id: &str) -> Call {
        self.binding.call("gateway", vec![Json::text(id)])
    }
}

/// A Workflow to start instances of, by the name of its binding.
pub struct Workflows {
    binding: Binding,
}

impl Workflows {
    pub fn new(binding: &str) -> Workflows {
        Workflows { binding: Binding::new(binding) }
    }

    /// Starts an instance, and gives its id. With no id, it gets a random one.
    pub fn create(&self, id: Option<&str>, parameters: Json) -> Result<String, Error> {
        let mut options = vec![("params", parameters)];
        if let Some(id) = id {
            options.push(("id", Json::text(id)));
        }
        let id = self.binding.call("create", vec![Json::object(options)]).get("id").json()?;
        Ok(String::from(id.as_text().unwrap_or("")))
    }

    /// An instance: `status`, `sendEvent`, `pause`, `resume`, `restart` and `terminate`.
    pub fn get(&self, id: &str) -> Call {
        self.binding.call("get", vec![Json::text(id)])
    }

    pub fn status(&self, id: &str) -> Result<Json, Error> {
        self.get(id).call("status", Vec::new()).json()
    }

    pub fn send_event(&self, id: &str, kind: &str, payload: Json) -> Result<(), Error> {
        let event = Json::object(vec![("type", Json::text(kind)), ("payload", payload)]);
        self.get(id).call("sendEvent", vec![event]).json()?;
        Ok(())
    }
}

pub struct RateLimit {
    binding: Binding,
}

impl RateLimit {
    pub fn new(binding: &str) -> RateLimit {
        RateLimit { binding: Binding::new(binding) }
    }

    /// Counts one more use of this key. False means that it is over the limit.
    pub fn allows(&self, key: &str) -> Result<bool, Error> {
        let result = self.binding.call("limit", vec![Json::object(vec![("key", Json::text(key))])]).json()?;
        Ok(match result.get("success") {
            Some(success) => success.as_bool() == Some(true),
            None => false,
        })
    }
}

/// The cache of the data center that this runs in. A key is a URL.
pub struct Cache {
    binding: Binding,
}

impl Cache {
    pub fn new() -> Cache {
        Cache::named("")
    }

    pub fn named(name: &str) -> Cache {
        Cache { binding: Binding { place: "cache", name: String::from(name) } }
    }

    pub fn get(&self, url: &str) -> Result<Option<Response>, Error> {
        match self.binding.call("match", vec![Json::text(url)]).send()? {
            Answer::Response(response) => Ok(Some(response)),
            _ => Ok(None),
        }
    }

    /// Keeps a response for as long as its `cache-control` header says.
    pub fn put(&self, url: &str, response: &Response) -> Result<(), Error> {
        let mut headers = Vec::new();
        for (name, value) in response.headers.iter() {
            headers.push(Json::List(vec![Json::text(name), Json::text(value)]));
        }
        let status = Json::int(response.status as i64);
        let stored = Json::object(vec![("$response", Json::int(0)), ("status", status), ("headers", Json::List(headers))]);
        self.binding.call("put", vec![Json::text(url), stored]).blob(response.body.clone()).json()?;
        Ok(())
    }

    pub fn delete(&self, url: &str) -> Result<bool, Error> {
        Ok(self.binding.call("delete", vec![Json::text(url)]).json()? == Json::Bool(true))
    }
}

/// The Workers of a dispatch namespace (Workers for Platforms).
pub struct Dispatch {
    binding: String,
}

impl Dispatch {
    pub fn new(binding: &str) -> Dispatch {
        Dispatch { binding: String::from(binding) }
    }

    pub fn fetch(&self, worker: &str, request: &Request) -> Result<Response, Error> {
        let mut fields = vec![self.binding.as_bytes(), worker.as_bytes()];
        push_request(&mut fields, request);
        response(wire::call(47, &fields[..])?)
    }
}
