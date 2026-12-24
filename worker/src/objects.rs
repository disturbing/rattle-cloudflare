//! Durable Objects: calling one, and being one.

use crate::bindings::{Binding, Call};
use crate::json::Json;
use crate::d1::{self, Rows, Value};
use crate::events::respond;
use crate::rpc::{self, ObjectMethod};
use crate::sockets::{self, Handlers, Socket};
use crate::{Error, Fields, Request, Response, push_request, request, response, text, wire};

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

pub(crate) struct Class {
    pub name: String,
    pub fetch: fn(&ObjectContext, Request) -> Response,
    pub alarm: fn(&ObjectContext) -> Result<(), Error>,
    pub sockets: Option<Handlers>,
}

/// The Durable Object that is running, with its storage. Nothing else of it lasts between two events.
pub struct ObjectContext {
    /// The name that it was called by, or its id if the runtime doesn't give that.
    pub name: String,
}

impl ObjectContext {
    pub fn get(&self, key: &str) -> Result<Option<Vec<u8>>, Error> {
        match wire::call(14, &[key.as_bytes()])? {
            Some(fields) => Ok(fields.into_iter().next()),
            None => Ok(None),
        }
    }

    pub fn put(&self, key: &str, value: &[u8]) -> Result<(), Error> {
        wire::call(15, &[key.as_bytes(), value])?;
        Ok(())
    }

    pub fn delete(&self, key: &str) -> Result<(), Error> {
        wire::call(16, &[key.as_bytes()])?;
        Ok(())
    }

    /// Runs a statement on the object's own SQLite database. The values are bound to its `?`s.
    pub fn sql(&self, sql: &str, values: &[Value]) -> Result<Rows, Error> {
        let mut encoded = Vec::new();
        for value in values.iter() {
            encoded.push(d1::encode(value));
        }
        let mut fields = vec![sql.as_bytes()];
        for value in encoded.iter() {
            fields.push(&value[..]);
        }
        d1::rows(wire::call(17, &fields[..])?.unwrap_or(Vec::new()))
    }

    /// When the alarm is set for, in milliseconds since 1970.
    pub fn alarm(&self) -> Result<Option<u64>, Error> {
        let time = Binding::storage().call("getAlarm", Vec::new()).json()?;
        Ok(match time.as_i64() {
            Some(time) => Some(time as u64),
            None => None,
        })
    }

    pub fn delete_alarm(&self) -> Result<(), Error> {
        Binding::storage().call("deleteAlarm", Vec::new()).json()?;
        Ok(())
    }

    /// Deletes everything that the object has stored.
    pub fn delete_all(&self) -> Result<(), Error> {
        Binding::storage().call("deleteAll", Vec::new()).json()?;
        Ok(())
    }

    /// Takes the WebSocket that the request asks for, under a tag. Answer the request with `Response::websocket`.
    pub fn accept(&self, tag: &str) -> Result<Socket, Error> {
        Ok(Socket::new(text(wire::call(23, &[tag.as_bytes()])?.unwrap_or(Vec::new()).into_iter().next())))
    }

    /// The object's open WebSockets that have this tag.
    pub fn sockets(&self, tag: &str) -> Result<Vec<Socket>, Error> {
        let mut sockets = Vec::new();
        for id in wire::call(25, &[tag.as_bytes()])?.unwrap_or(Vec::new()).into_iter() {
            sockets.push(Socket::new(text(Some(id))));
        }
        Ok(sockets)
    }

    /// Runs the alarm handler at this time, in milliseconds since 1970. An object has one alarm.
    pub fn set_alarm(&self, time: u64) -> Result<(), Error> {
        wire::call(18, &[time.to_string().as_bytes()])?;
        Ok(())
    }
}

pub(crate) fn run(classes: &Vec<Class>, methods: &Vec<ObjectMethod>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let context = ObjectContext { name: text(event.next()) };
    let kind = text(event.next());
    if kind == "rpc" {
        return rpc::run_object(methods, &class, &context, event);
    }
    for candidate in classes.iter() {
        if candidate.name == class {
            if kind == "alarm" {
                return (candidate.alarm)(&context);
            }
            if kind == "fetch" {
                return respond((candidate.fetch)(&context, request(event)));
            }
            return match &candidate.sockets {
                Some(handlers) => sockets::run(handlers, &context, kind.as_str(), event),
                None => Err(Error(format!("{class} has no handlers for WebSockets"))),
            };
        }
    }
    Err(Error(format!("this Worker has no Durable Object {class}")))
}
