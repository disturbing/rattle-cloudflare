//! Methods that other Workers call (RPC), on an entrypoint of this Worker or on a Durable Object.

use crate::bindings::Answer;
use crate::events::respond;
use crate::json::Json;
use crate::objects::ObjectContext;
use crate::streams::Stream;
use crate::{Error, Fields, text, wire};

/// What a method was called with.
pub struct Arguments {
    /// Each argument. Bytes, streams and dates in them have stand-ins: `{"$bytes": 0}`, `{"$stream": "0"}` and
    /// `{"$date": 0}`, in milliseconds since 1970.
    pub values: Vec<Json>,
    /// The `props` of the caller's binding, which the caller can't change. `Json::Null` without any, and in a Durable Object.
    pub props: Json,
    /// The bytes that `{"$bytes": 0}` and so on stand for.
    pub blobs: Vec<Vec<u8>>,
}

impl Arguments {
    pub fn get(&self, index: usize) -> Option<&Json> {
        if index < self.values.len() { Some(&self.values[index]) } else { None }
    }

    pub fn text(&self, index: usize) -> Result<&str, Error> {
        if let Some(value) = self.get(index) {
            if let Some(text) = value.as_text() {
                return Ok(text);
            }
        }
        Err(Error(format!("argument {index} has to be a string")))
    }

    pub fn int(&self, index: usize) -> Result<i64, Error> {
        if let Some(value) = self.get(index) {
            if let Some(number) = value.as_i64() {
                return Ok(number);
            }
        }
        Err(Error(format!("argument {index} has to be an integer")))
    }

    /// An argument that is a `Uint8Array` or an `ArrayBuffer`.
    pub fn bytes(&self, index: usize) -> Result<&[u8], Error> {
        if let Some(value) = self.get(index) {
            if let Some(bytes) = self.blob(value) {
                return Ok(bytes);
            }
        }
        Err(Error(format!("argument {index} has to be bytes")))
    }

    /// The bytes that a `{"$bytes": 0}` stands for, for those inside another argument.
    pub fn blob(&self, stand_in: &Json) -> Option<&[u8]> {
        let at = stand_in.get("$bytes")?.as_i64()?;
        if at >= 0 && (at as usize) < self.blobs.len() { Some(&self.blobs[at as usize][..]) } else { None }
    }

    /// An argument that is a `ReadableStream`.
    pub fn stream(&self, index: usize) -> Result<Stream, Error> {
        if let Some(value) = self.get(index) {
            if let Some(id) = value.get("$stream") {
                if let Some(id) = id.as_text() {
                    return Ok(Stream::new(String::from(id)));
                }
            }
        }
        Err(Error(format!("argument {index} has to be a stream")))
    }
}

pub(crate) struct Method {
    pub class: String,
    pub name: String,
    pub handler: fn(Arguments) -> Result<Answer, Error>,
    pub references: bool,
}

pub(crate) struct ObjectMethod {
    pub class: String,
    pub name: String,
    pub handler: fn(&ObjectContext, Arguments) -> Result<Answer, Error>,
}

fn arguments(mut event: Fields, references: bool) -> Result<Arguments, Error> {
    let props = Json::parse(&text(event.next()))?;
    let mut payload = Json::parse(&text(event.next()))?;
    if let Some(values) = payload.get("references") {
        if !references {
            return Err(Error(String::from("a Rattle Worker takes only data, bytes and streams as arguments")));
        }
        payload = values.clone();
    }
    let Json::List(values) = payload else {
        return Err(Error(String::from("the host gives a list of arguments")));
    };
    Ok(Arguments { values, props, blobs: event.collect() })
}

fn finish(answer: Answer) -> Result<(), Error> {
    match answer {
        Answer::Reference(index) => wire::call(48, &["reference".as_bytes(), index.to_string().as_bytes()])?,
        Answer::Json(value) => wire::call(48, &["json".as_bytes(), value.write().as_bytes()])?,
        Answer::JsonWithBytes(value, blobs) => {
            let json = value.write();
            let mut fields: Vec<&[u8]> = vec!["json-bytes".as_bytes(), json.as_bytes()];
            for blob in blobs.iter() {
                fields.push(&blob[..]);
            }
            wire::call(48, &fields[..])?
        }
        Answer::Bytes(bytes) => wire::call(48, &["bytes".as_bytes(), &bytes[..]])?,
        Answer::Stream(stream) => wire::call(48, &["stream".as_bytes(), stream.id.as_bytes()])?,
        Answer::Response(response) => return respond(response),
    };
    Ok(())
}

pub(crate) fn run(methods: &Vec<Method>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let name = text(event.next());
    for method in methods.iter() {
        if method.class == class && method.name == name {
            return finish((method.handler)(arguments(event, method.references)?)?);
        }
    }
    Err(Error(format!("{class} has no method {name}")))
}

pub(crate) fn run_object(methods: &Vec<ObjectMethod>, class: &str, context: &ObjectContext, mut event: Fields) -> Result<(), Error> {
    let name = text(event.next());
    for method in methods.iter() {
        if method.class == class && method.name == name {
            return finish((method.handler)(context, arguments(event, false)?)?);
        }
    }
    Err(Error(format!("{class} has no method {name}")))
}
